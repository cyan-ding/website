---
title: Teaching a Local 35B MoE to Browse WebArena
date: 2026-12-12
summary: Post-training Qwen4-35B-A3B with Halo as the planner for Bro: 22.8% to 36.5% on held-out WebArena, and what actually moved the score.
---

Track: Halo Competition (`ft-hf`, partner track: `modal`), December 2026

I post-trained `Qwen/Qwen4-35B-A3B` with [Halo](https://github.com/whitecircle/halo) to be the planner behind [Bro](https://github.com/cyan-ding/bro), a local browser agent that reads compact page snapshots and outputs one-line actions like `click 12`. On 146 held-out [WebArena-Verified](https://github.com/ServiceNow/webarena-verified) tasks across three self-hosted sites, pass rate rises from 22.8% to 36.5%. That is +13.7 points over the base model.

<img src="/bro-webarena/held-out.png" alt="Held-out pass rate across models on 146 WebArena tasks" />

Self-play SFT did almost all of the heavy lifting. Online RL on top of SFT stayed inside the eval noise on greedy decoding, though it gave us a real testbed for a handful of MoE RL tricks: Dr. GRPO, constant-expert routing replay, grouped expert LoRA with Muon, and route-hinted self-distillation on failed rollouts. This writeup covers both the results and the RL infra.

## Setup and Results

WebArena-Verified provides real Dockerized websites (a store, its Magento admin panel, and a Reddit clone) and deterministic evaluators that check the final answer and browser network trace, with no LLM judge. We took all 473 single-site tasks across those three sites and split them by intent template so no test template appears in training: 327 for training and 146 held out.

We measured under two protocols because SFT and RL trained on different slices of the task pool:

- **Protocol A (headline):** all 146 held-out tasks (75 read-only, 71 mutating), 3 greedy passes at temperature 0, 25-step cap, 400 tokens per turn, sites reset from fresh images before every pass, bf16 served by SGLang. Because SFT trained on both read-only and mutating tasks, this is the full end-to-end eval; for RL, which trained only on read-only tasks, the 71 mutating tasks act as a generalization and regression check.
- **Protocol B (in-distribution RL eval):** the 75 read-only held-out tasks, 3 sampled episodes each at temperature 1.0, `top_p` 1.0, thinking off. This matches both the task type and the sampling distribution GRPO actually trained on.

| Model | Protocol A (146 tasks, greedy) | Per pass | Protocol B (75 read-only, sampled) |
|---|---:|---|---:|
| Base `Qwen4-35B-A3B` | 22.8% | 32 / 31 / 37 | 21.8% |
| GRPO from base (60 steps) | 21.2% | 34 / 28 / 31 | — |
| SFT round 1 (926 rows) | 30.6% | 45 / 43 / 46 | — |
| SFT round 2 (2,508 rows) | 36.1% | 52 / 55 / 51 | — |
| SFT round 3 (3,528 rows) | 36.3% | 52 / 53 / 54 | 36.0% |
| GRPO from SFT 3 (80 steps, no distillation) | 36.8% | 56 / 53 / 52 | — |
| **SFT 3 + GRPO + self-distillation, step 20 (submitted)** | **36.5%** | 53 / 56 / 51 | **40.4%** |
| SFT 3 + GRPO + self-distillation, step 50 | — | — | 39.1% |

Paired by task under Protocol A, the submitted model beats the base model by +13.7 points: 41 tasks improved and 9 regressed. Against SFT round 3, step 20 is +0.2 points under Protocol A (95% interval −3.2 to +3.4) and +4.4 points under Protocol B (95% interval −0.9 to +10.2). Both sit inside run-to-run variance.

<img src="/bro-webarena/read-only-split.png" alt="Protocol B sampled read-only results and Protocol A read-only vs. mutating breakdown" />

*Left: Protocol B (75 read-only tasks, sampled at T=1.0), matching RL's task type and decoding. Right: Protocol A split by task type — RL trained on read-only tasks only, so the 71 mutating tasks act as a generalization and regression check (read-only 38.2% → 40.4%, mutating 34.3% → 32.4% from SFT round 3 to step 20).*

## Self-Play SFT

Base `Qwen4-35B-A3B` was not trained for Bro's action syntax; it wraps actions in prose or emits broken tool calls. Before touching RL, we ran three rounds of rejection-sampled SFT:

1. Roll out the current model on the 327 training tasks.
2. Keep the shortest solved episodes.
3. Strip prose and malformed calls so the model trains only on the clean action lines Bro actually executed.

Three rounds grew the dataset from 926 to 2,508 to 3,528 rows. Held-out accuracy climbed from 22.8% to 30.6%, then 36.1%, and plateaued at 36.3%.

## The RL Stack and Tricks

Starting from the merged SFT round-3 checkpoint, we ran 50 steps of online environmental GRPO on 3× B200: 2 GPUs training with FSDP2 and 1 GPU serving SGLang, running 64 episodes per step across 8 tasks with 8 rollouts each. We restricted RL to a 125-task pool of read-only tasks because 8 concurrent rollouts on a mutating shopping task would overwrite each other's state.

<img src="/bro-webarena/rl-curve.png" alt="Solve rate during 50 steps of RL from SFT round 3" />

*Training solve rate (5-step rolling mean over noisy per-step task draws) and single-pass in-run evals every 10 steps on the 75 read-only held-out tasks.*

Seven RL and MoE tricks went into making this run stable and fast without touching Halo's core code.

### 1. Dr. GRPO (`loss_type: dr_grpo`)

Standard GRPO divides loss by each trajectory's token length, which shrinks the per-token penalty on long, wandering failures relative to short ones. `dr_grpo` normalizes by a constant instead, so a 25-step failure carries full per-token weight.

### 2. Constant Experts via Routing Replay (`routing_replay: recompute`)

In a 256-expert MoE, bf16 rounding alone flips expert routing between the no-grad scoring pass and the gradient update pass on identical weights. Those routing flips inject gradient noise directly into the policy update. Setting `routing_replay: recompute` records which experts fired in the no-grad pass and replays that exact expert selection during the update pass, keeping the active experts constant across both. During our teacher pass, we pause replay with `self._routing_replay_paused()` so the frozen teacher routes its own tokens.

### 3. Sampler–Trainer Alignment (`score_centering_top_k: 16`, `isr_opsm_delta: 0.5`)

SGLang generates rollouts while the FSDP2 trainer computes updates, and 1-step prefetch makes rollouts slightly off-policy. We pair top-16 score centering with unfiltered on-policy sampling (`T=1.0`, `top_p=1.0`) and set `isr_opsm_delta: 0.5`, which masks out any stale failed trajectory whose mean log-ratio drifts more than 0.5 nats from the trainer.

### 4. Grouped Expert LoRA + Muon

Earlier runs only adapted attention and GatedDeltaNet projections (`q/k/v/o_proj`, `in_proj_qkv/z/a/b`, `out_proj`), leaving all 256 routed experts frozen. For the final run, we added `experts` to `lora_target_modules` so Halo attaches its native grouped LoRA (`r=16`, `alpha=32`) to every routed expert's fused `gate_up_proj` and `down_proj`. That adds about 0.92B adapter parameters alongside about 25M on attention and SSM layers.

Binary RL rewards carry very few bits of information across roughly 3,000 episodes, so capacity is not the bottleneck. We picked `r=16` because it is the smallest multiple of 8 (required by Halo's expert adapters) that still gives Muon (`optim: muon`) a multi-directional matrix per expert for Newton-Schulz orthogonalization, while 1D parameters stay on bf16 AdamW.

### 5. Reward Shaping from Failure Forensics

Inspecting all 1,594 failed episodes from our earlier 80-step GRPO run revealed two clear patterns. First, 1,499 ended in a wrong `done` guess rather than timing out. Second, 43% repeated the same action four or more times, versus 14% of solved episodes. Because a wrong `done` scored 0 — the same as timing out — guessing early carried no downside.

We updated `BroWebArenaEnvironment` to penalize both directly:

- **Solved:** `1.0 - 0.01 × steps`. The step penalty applies only to solved episodes, so giving up early never helps.
- **Wrong `done`:** `-0.1`, strictly worse than timing out at `0`.
- **Looping:** `-0.02` per repeat of any action past its 3rd occurrence, capped at `-0.2`.

### 6. Route-Hinted Self-Distillation on Failed Rollouts (`opd_trainer.py`)

In standard GRPO, a task where all 8 rollouts fail produces zero advantage and zero gradient. In our 80-step run, 137 of 320 groups were all-fail.

To get dense signal on failures, we subclassed Halo's environmental GRPO trainer in about 180 lines (`bro_webarena/opd_trainer.py`) to add a reverse-KL self-distillation term on failed rollouts only, weighted at `opd_beta: 0.1`:

- **Frozen teacher:** we run the teacher pass with `unwrapped.disable_adapter()`, which switches off both attention and grouped expert adapters so the teacher stays pinned to the SFT round-3 model.
- **Route-only hints:** each failed turn is re-scored by the teacher with a short per-task hint spliced right before `<|im_end|>`. The hint describes how to navigate to the right page and never gives away the final answer.
- **Partial `done` masking:** on tasks where a hint could still cue the ending, we mask the distillation loss on the data after `done OPERATION` while keeping the `done OPERATION` tokens themselves in the loss.

We learned those three rules the hard way. An earlier reward-free distillation run gave the teacher the reference answer, masked the entire `done` line, and used the live policy as its own teacher. Because stopping early left the loss completely, the model collapsed by step 13. Mean episode length dropped from 11.7 to 1.2 steps, solve rate fell from 39% to 1%, and the model hallucinated `done retrieve ["Sarah Miller"]` on the opening dashboard. Pinning the teacher to the frozen SFT model, stripping answers from the hints, and keeping GRPO as the main loss prevented any collapse across all 50 steps.

### 7. Zero-Patch Halo Integration and 2-Bit Mac Builds

Bro rebuilds its full observation prompt every turn (`rewrites_history_in_view = True`), which turns every turn into an independent prompt-reply row. That lets us plug straight into Halo's chunked log-prob scorer and SDPG loss with zero edits under `halo/`.

For local deployment on a Mac inside a 12 GB memory cap, `bro_webarena/gguf_delta.py` and `gguf_splice.py` quantize only the tensors changed by SFT into an approximately 1.08 GB delta and splice it into Unsloth's `UD-Q2_K_XL` build in about 25 seconds. For step 20, where routed experts also changed, `bro_webarena/gguf_quantize.py` quantizes the folded checkpoint whole with an importance matrix into `qwen4-step20-UD-Q2_K_XL.gguf` (27.68 GB). The spliced round-2 2-bit build runs under Splash at 1.32 s per planner call, compared to 2.16 s for the base 2-bit build. Held-out WebArena pass rate at 2-bit has not been measured yet.

## Local 2-Bit Live-Web Generalization

To check whether the 2-bit step-20 build (`qwen4-step20-UD-Q2_K_XL.gguf`) transfers outside the three self-hosted WebArena sites, we ran it locally on both live-web benchmarks from [Bro](https://github.com/cyan-ding/bro) — [Emergence WebVoyager](https://github.com/EmergenceAI/EmergenceWebVoyager) (535 tasks across 15 public sites) and [Online-Mind2Web](https://github.com/OSU-NLP-Group/Online-Mind2Web) (300 tasks across 145 public domains) — which share zero domains and zero tasks with the WebArena training set. Both ran text-only in headless Chrome on an Apple M4 Max (36 GB) served by Splash under a 12 GB memory cap, with a 25-step and 240 s cap per task.

<img src="/bro-webarena/live-web.png" alt="Out-of-distribution live-web pass rate and median time per task" />

*Local 2-bit comparison against Bro's published `Qwen3.6-35B-A3B` 2-bit baseline: Emergence WebVoyager rises from 45.2% to 69.9% (374 / 535; median 45.6 s to 24.1 s, solved median 22.2 s), and Online-Mind2Web rises from 22.7% to 33.3% (100 / 300; median 54.3 s to 45.4 s, solved median 22.9 s).*

On Online-Mind2Web (scored with the official WebJudge on `openai/gpt-6-luna`, matching Bro's README), step 20 passed **47 / 80** easy (58.8%), **43 / 141** medium (30.5%), and **10 / 79** hard (12.7%), compared to 35 / 29 / 4 for `Qwen3.6-35B-A3B`. Two caveats apply to the comparison: `Qwen4-35B-A3B` base at 2-bit was not run on these live-web sets (so the gap over `Qwen3.6` combines the base model upgrade and post-training), and Emergence WebVoyager was judged by `openrouter/google/gemini-3-flash-preview` because `google/gemini-2.5-flash` is no longer served on OpenRouter.

<video controls playsinline preload="metadata" src="/bro-webarena/demo-ira.mp4">Side-by-side on Online-Mind2Web hard IRA calculator task: step 20 passes in 23.5 s (8 steps), Qwen3.6 fails after 153.3 s (25 steps)</video>

*Same laptop, same Bro harness, 4x speed (timers show real seconds). An out-of-distribution Online-Mind2Web hard task: fill six parameters into a Traditional vs. Roth IRA calculator and render the comparison chart. Left (`Qwen4-35B-A3B` step 20, 2-bit) finishes in 23.5 s and 8 steps; right (`Qwen3.6-35B-A3B`, 2-bit) gets stuck on an eligibility form and hits the 25-step cap after 153.3 s.*

## What Didn't Work

- **GRPO from the base model** dropped accuracy from 22.8% to 21.2%. The base model never solved 98 of 166 training tasks in 8 tries, leaving most groups with no reward signal.
- **RL on a fixed 125-task pool** never separated cleanly from SFT under greedy decoding: 36.8% without distillation and 36.5% with it. Published WebArena RL runs that move past the 35% plateau scale up to hundreds or thousands of generated tasks.
- **Three manual prompt rules** targeting checker quirks (using `not_found`, menu navigation, admin Filters) scored 37.2% vs 36.3%, inside noise. Because the split is by intent template, training-set quirks do not repeat at test time.
- **Thinking was off throughout RL (`rollout_thinking: false`)** to preserve Bro's low-latency local action syntax. With only a few action tokens per turn, GRPO had no reasoning scratchpad to shape; multi-turn web-agent and RLVR ablations (WebAgent-R1, Aletheia) suggest short or selective thinking may be needed for RL to move larger models past SFT.
- **Mutating tasks in RL** were excluded because concurrent rollouts share one site container; per-rollout site isolation is left for future work.

## Third-Party Models, Datasets, and Code

- **Base model:** [`Qwen/Qwen4-35B-A3B`](https://huggingface.co/Qwen/Qwen4-35B-A3B)
- **Training framework:** [`whitecircle/halo`](https://github.com/whitecircle/halo) v1.3.0 (`competition` branch, commit `f08583f65e4bb927f0f3d61d6d16daaa01ef7824`)
- **Tasks and evaluators:** [`ServiceNow/webarena-verified`](https://github.com/ServiceNow/webarena-verified), specifically `assets/dataset/webarena-verified.json` at commit `6473f72`, built on [WebArena](https://github.com/web-arena-x/webarena)
- **WebArena site images:** [`am1n3e`](https://hub.docker.com/u/am1n3e) (`webarena-verified-shopping`, `webarena-verified-shopping_admin`, `webarena-verified-reddit`)
- **2-bit quantization recipe:** [`unsloth/Qwen4-35B-A3B-GGUF`](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF), using the `UD-Q2_K_XL` per-tensor types
- **Browser harness:** [`cyan-ding/bro`](https://github.com/cyan-ding/bro)

## Links

- [Code (`halo` fork, branch `work`)](https://github.com/cyan-ding/halo/tree/work/bro_webarena)
- [LoRA adapters](https://huggingface.co/blueplus/bro-webarena-qwen4-adapters)
- [2-bit GGUF builds](https://huggingface.co/blueplus/bro-webarena-qwen4-gguf)
- [Tasks and training data](https://huggingface.co/datasets/blueplus/bro-webarena-tasks)
- [All eval episodes and training logs](https://huggingface.co/buckets/blueplus/bro-webarena-runs)
