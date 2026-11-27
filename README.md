# Squeeze screenshots into the smallest PNG

[![png-squeeze-01-run-20261127 on make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/keikuroba/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/keikuroba/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for make.fun bounty `png-squeeze-01-run-20261127`: one program that rewrites
each 1280x720 RGBA screenshot as a lossless PNG in as few bytes as it can.

## Program

`main.ts` (Node 22, no dependencies) reads every instance from `/input/<id>/image.png`
and writes `/output/<id>/image.png`. It decodes the stored PNG, then screens the
lossless forms the contest's own scale compressor screens — a palette form (at most
256 colours, by count, by luminance, and by a greedy nearest-neighbour path through
colour space) and a channels form (grey / grey+alpha / RGB / RGBA, with a tRNS key
when the image has one fully transparent value) — each with fixed filters, the
minimum-sum and fewest-pairs heuristics, and per-row brute force (each filter
weighed by zlib at level 4 after the 32 KiB written before it). The winner is
re-compressed by a shortest-path optimal-parse deflate (hash-chain matches at every
position, DP over token costs, iterated with re-estimated Huffman lengths), or by
zlib level 9 when that is smaller.

Practice set (8 instances, local Node v24): score 714,605 of 1,000,000 — the house
baseline fixed-paeth 1.0.0 scores 420,399 on the same set, the scale 666,667.
Deterministic: two runs write byte-identical outputs; the whole set takes ~33 s
locally, inside the 60 s wall. No network, no clock reads, no randomness.

## Method

- Colour-type reduction first: flat screenshots collapse to a palette (a third of
  the bytes of RGBA or less), grey ones to one byte a pixel.
- Per-row filter choice by brute force, not one fixed filter for the whole image.
- Optimal-parse deflate with length-limited Huffman codes and dynamic/fixed block
  choice, iterated so the cost model matches the tokens it prices.
