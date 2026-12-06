"""Export PS4 target-speaker extraction (huggingface.co/TaurenMountain/PS4) to ONNX.

    python -I backend/tools/export_tse_onnx.py <checkpoint_epoch037.pt> [--out models]

Needs torch + torchaudio (the plugin venv). Writes tse_ps4_encoder.onnx and
tse_ps4_separator.onnx and prints parity against the torch originals.

The module definitions are copied from PS4's inference.py (Ning et al. 2026,
Apache License 2.0, http://www.apache.org/licenses/LICENSE-2.0, provided "AS
IS"), cut to the one configuration the checkpoint uses; parameter names match
the checkpoint. The checkpoint is loaded with weights_only=True.
"""

import argparse
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
import torchaudio

EPS = torch.finfo(torch.float32).eps


class ConvReluBn(nn.Module):
    def __init__(self, cin, cout, k=1, pad=0):
        super().__init__()
        self.conv, self.bn = nn.Conv1d(cin, cout, k, 1, pad), nn.BatchNorm1d(cout)

    def forward(self, x):
        return self.bn(F.relu(self.conv(x)))


class Res2Conv(nn.Module):
    def __init__(self, ch, k, pad, dil, scale=8):
        super().__init__()
        self.width = ch // scale
        self.convs = nn.ModuleList(nn.Conv1d(self.width, self.width, k, 1, pad, dil) for _ in range(scale - 1))
        self.bns = nn.ModuleList(nn.BatchNorm1d(self.width) for _ in range(scale - 1))

    def forward(self, x):
        parts = torch.split(x, self.width, 1)
        out, sp = [], parts[0]
        for i, (conv, bn) in enumerate(zip(self.convs, self.bns)):
            sp = bn(F.relu(conv(sp + parts[i] if i else sp)))
            out.append(sp)
        return torch.cat(out + [parts[-1]], 1)


class SE(nn.Module):
    def __init__(self, ch):
        super().__init__()
        self.linear1, self.linear2 = nn.Linear(ch, 128), nn.Linear(128, ch)

    def forward(self, x):
        return x * torch.sigmoid(self.linear2(F.relu(self.linear1(x.mean(2))))).unsqueeze(2)


class SERes2Block(nn.Module):
    def __init__(self, ch, pad, dil):
        super().__init__()
        self.se_res2block = nn.Sequential(ConvReluBn(ch, ch), Res2Conv(ch, 3, pad, dil), ConvReluBn(ch, ch), SE(ch))

    def forward(self, x):
        return x + self.se_res2block(x)


class ASTP(nn.Module):
    """Attentive statistics pooling with global context."""

    def __init__(self, dim, bottleneck=128):
        super().__init__()
        self.linear1, self.linear2 = nn.Conv1d(dim * 3, bottleneck, 1), nn.Conv1d(bottleneck, dim, 1)

    def forward(self, x):
        mean = x.mean(-1, keepdim=True).expand_as(x)
        std = torch.sqrt(torch.var(x, dim=-1, keepdim=True) + 1e-7).expand_as(x)
        alpha = torch.softmax(self.linear2(torch.tanh(self.linear1(torch.cat((x, mean, std), 1)))), 2)
        mu = (alpha * x).sum(2)
        var = (alpha * x**2).sum(2) - mu**2
        return torch.cat([mu, torch.sqrt(var.clamp(min=1e-7))], 1)


class Ecapa(nn.Module):
    """ECAPA-TDNN (512 channels): log-mel (B, T, 80) -> embedding (B, 192)."""

    def __init__(self):
        super().__init__()
        self.layer1 = ConvReluBn(80, 512, 5, 2)
        self.layer2, self.layer3, self.layer4 = (SERes2Block(512, d, d) for d in (2, 3, 4))
        self.conv = nn.Conv1d(1536, 1536, 1)
        self.pool = ASTP(1536)
        self.bn = nn.BatchNorm1d(3072)
        self.linear = nn.Linear(3072, 192)

    def forward(self, x):
        o1 = self.layer1(x.permute(0, 2, 1))
        o2 = self.layer2(o1)
        o3 = self.layer3(o2)
        o4 = self.layer4(o3)
        return self.linear(self.bn(self.pool(F.relu(self.conv(torch.cat([o2, o3, o4], 1))))))


class ResRNN(nn.Module):
    def __init__(self, size):
        super().__init__()
        self.norm = nn.GroupNorm(1, size, EPS)
        self.rnn = nn.LSTM(size, size * 2, 1, batch_first=True, bidirectional=True)
        self.proj = nn.Linear(size * 4, size)

    def forward(self, x):
        y, _ = self.rnn(self.norm(x).transpose(1, 2))
        return x + self.proj(y).transpose(1, 2)


class BSNet(nn.Module):
    """Intra-band RNN over time, then inter-band RNN across the bands."""

    def __init__(self, nband=32, dim=128):
        super().__init__()
        self.nband, self.dim = nband, dim
        self.band_rnn, self.band_comm = ResRNN(dim), ResRNN(dim)

    def forward(self, x):  # (B, nband * dim, T)
        b, _, t = x.shape
        y = self.band_rnn(x.view(b * self.nband, self.dim, t)).view(b, self.nband, self.dim, t)
        y = y.permute(0, 3, 2, 1).reshape(b * t, self.dim, self.nband)
        y = self.band_comm(y).view(b, t, self.dim, self.nband).permute(0, 3, 2, 1)
        return y.reshape(b, -1, t)


class Fuse(nn.Module):
    """Multiplicative speaker conditioning of the band features."""

    def __init__(self):
        super().__init__()
        self.fc = nn.Module()
        self.fc.linear = nn.Linear(192, 128)

    def forward(self, x, emb):  # x (B, nband, 128, T), emb (B, 192)
        return x * self.fc.linear(emb)[:, None, :, None]


class Separator(nn.Module):
    """PS4's BSRNN minus STFT/iSTFT and minus the speaker encoder:
    spectrum (B, 2, 257, F) + embedding (B, 192) -> extracted spectrum."""

    def __init__(self):
        super().__init__()
        bw = [int(np.floor(hz / 8000.0 * 257)) for hz in (100, 200, 500, 2000)]
        self.band_width = [bw[0]] * 15 + [bw[1]] * 10 + [bw[2]] * 5 + [bw[3]]
        self.band_width.append(257 - sum(self.band_width))
        n = len(self.band_width)
        self.BN = nn.ModuleList(nn.Sequential(nn.GroupNorm(1, w * 2, EPS), nn.Conv1d(w * 2, 128, 1)) for w in self.band_width)
        self.separator = nn.Module()
        self.separator.separation = nn.ModuleList([Fuse()] + [BSNet(n) for _ in range(6)])
        self.mask = nn.ModuleList(
            nn.Sequential(
                nn.GroupNorm(1, 128, EPS), nn.Conv1d(128, 512, 1), nn.Tanh(),
                nn.Conv1d(512, 512, 1), nn.Tanh(), nn.Conv1d(512, w * 4, 1),
            )
            for w in self.band_width
        )

    def forward(self, spec, emb):
        b, i, bands = spec.shape[0], 0, []
        for bw, norm in zip(self.band_width, self.BN):
            bands.append(spec[:, :, i : i + bw])
            i += bw
        x = torch.stack([norm(s.reshape(b, -1, s.shape[-1])) for s, norm in zip(bands, self.BN)], 1)
        seps = self.separator.separation
        x = seps[0](x, emb).reshape(b, -1, x.shape[-1])
        for net in seps[1:]:
            x = net(x)
        x = x.view(b, len(bands), 128, -1)
        out = []
        for k, (s, mk) in enumerate(zip(bands, self.mask)):
            o = mk(x[:, k]).reshape(b, 2, 2, s.shape[2], -1)
            m = o[:, 0] * torch.sigmoid(o[:, 1])
            out.append(torch.stack([s[:, 0] * m[:, 0] - s[:, 1] * m[:, 1], s[:, 0] * m[:, 1] + s[:, 1] * m[:, 0]], 1))
        return torch.cat(out, 2)


class Net(Separator):
    """The separator plus the speaker encoder, under the checkpoint's own key names."""

    def __init__(self):
        super().__init__()
        self.spk_model = Ecapa()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[2] / "models")
    args = parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from backend.voice_extract import ENCODER_FILE, SEPARATOR_FILE, encoder_features, istft, stft

    net = Net().eval()
    state = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    state = state.get("model", state)
    mel = torchaudio.transforms.MelSpectrogram(16000, 512, 512, 128, f_min=20, window_fn=torch.hamming_window, n_mels=80)
    pre = lambda x: x - 0.97 * F.pad(x[None, None], (1, 0), "reflect")[0, 0, :-1]  # noqa: E731
    keys = net.load_state_dict(state, strict=False)
    print("missing", keys.missing_keys, "unexpected (front end buffers expected)", len(keys.unexpected_keys))
    enc, sep = net.spk_model, net

    rng = np.random.default_rng(0)
    wav = (rng.standard_normal(48000) * 0.1).astype(np.float32)
    enr = (rng.standard_normal(64000) * 0.1).astype(np.float32)
    with torch.no_grad():
        feats = (mel(pre(torch.from_numpy(enr))) + 1e-8).log()
        feats = (feats - feats.mean(-1, keepdim=True)).T.numpy()
        spec = stft(wav)
        spec_t = torch.stft(torch.from_numpy(wav), 512, 128, window=torch.hann_window(512), return_complex=True).numpy()
        emb = enc(torch.from_numpy(feats)[None])
    print("log-mel numpy vs torch   max|diff|", float(np.abs(encoder_features(enr) - feats).max()))
    print("stft numpy vs torch      max|diff|", float(np.abs(spec[0] + 1j * spec[1] - spec_t).max()))
    print("istft(stft(x)) vs x      max|diff|", float(np.abs(istft(spec, wav.size) - wav).max()))
    print("embedding norm", float(emb.norm()))

    args.out.mkdir(parents=True, exist_ok=True)
    paths = (args.out / ENCODER_FILE, args.out / SEPARATOR_FILE)
    _no_onnx_package()
    torch.onnx.export(enc, (torch.from_numpy(feats)[None],), str(paths[0]), input_names=["feats"],
                      output_names=["embedding"], dynamic_axes={"feats": {1: "T"}}, opset_version=17, dynamo=False)
    torch.onnx.export(sep, (torch.from_numpy(spec)[None], emb), str(paths[1]), input_names=["spec", "embedding"],
                      output_names=["est"], dynamic_axes={"spec": {3: "F"}, "est": {3: "F"}}, opset_version=17, dynamo=False)

    import onnxruntime as ort

    se, ss = (ort.InferenceSession(str(p), providers=["CPUExecutionProvider"]) for p in paths)
    e2 = se.run(None, {"feats": feats[None]})[0]
    print("onnx encoder vs torch    max|diff|", float(np.abs(e2 - emb.numpy()).max()))
    s2 = stft((rng.standard_normal(80000) * 0.1).astype(np.float32))  # another length: the axis is dynamic
    with torch.no_grad():
        want = sep(torch.from_numpy(s2)[None], torch.from_numpy(e2))[0].numpy()
    got = ss.run(None, {"spec": s2[None], "embedding": e2})[0][0]
    print("onnx separator vs torch  max|diff|", float(np.abs(got - want).max()), "of", float(np.abs(want).max()))
    return 0


def _no_onnx_package() -> None:
    """The legacy exporter imports `onnx` only to splice in onnxscript functions; there are none here."""
    try:
        import onnx  # noqa: F401
    except ImportError:
        from torch.onnx._internal.torchscript_exporter import onnx_proto_utils

        onnx_proto_utils._add_onnxscript_fn = lambda model_bytes, custom_opsets: model_bytes


if __name__ == "__main__":
    raise SystemExit(main())
