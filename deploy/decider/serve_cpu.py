"""Runs `strands-decider` with a fix for slow bfloat16 attention on some CPUs.

The weights only fit in memory as bfloat16, but PyTorch's scaled dot product attention in
bfloat16 is about 100 times slower than in float32 on the aarch64 CPU this was measured on
(see docs/spike-results.md). Only that operation is computed in float32. CPU only.
"""

import sys

import torch
import torch.nn.functional as functional
from strands_decider.cli import app

_original = functional.scaled_dot_product_attention


def _attention_in_float32(query, key, value, attn_mask=None, *args, **kwargs):
    if query.dtype != torch.bfloat16 or query.device.type != "cpu":
        return _original(query, key, value, attn_mask, *args, **kwargs)
    if attn_mask is not None and attn_mask.is_floating_point():
        attn_mask = attn_mask.float()
    result = _original(query.float(), key.float(), value.float(), attn_mask, *args, **kwargs)
    return result.to(torch.bfloat16)


functional.scaled_dot_product_attention = _attention_in_float32

if __name__ == "__main__":
    app(args=sys.argv[1:])
