<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/banner-dark.svg">
    <img src="assets/readme/banner-light.svg" width="100%" alt="Chisle: fewer tokens in, fewer tokens out, same answers.">
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/JayPokale/Chisle/stargazers"><img src="https://img.shields.io/github/stars/JayPokale/Chisle?style=flat-square&color=d78a3c&label=stars" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/chisle"><img src="https://img.shields.io/npm/v/chisle?style=flat-square&color=d78a3c&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/chisle"><img src="https://img.shields.io/npm/dm/chisle?style=flat-square&color=d78a3c&label=downloads" alt="npm downloads per month"></a>
  <img src="https://img.shields.io/badge/agents-13-d78a3c?style=flat-square" alt="Works with 13 agents">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-d78a3c?style=flat-square" alt="MIT license"></a>
  <a href="https://github.com/JayPokale"><img src="https://img.shields.io/github/followers/JayPokale?style=flat-square&logo=github&color=d78a3c&label=follow%20%40JayPokale" alt="Follow @JayPokale on GitHub"></a>
  <a href="https://github.com/sponsors/JayPokale"><img src="https://img.shields.io/badge/Sponsor-EA4AAA?style=flat-square&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
  <a href="https://buymeacoffee.com/jaypokale3b"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-FFDD00?style=flat-square&logo=buymeacoffee&logoColor=black" alt="Buy me a coffee"></a>
</p>

<p align="center">
  <sub><b>English</b> &middot; <a href="i18n/README.es.md">Español</a> &middot; <a href="i18n/README.ko.md">한국어</a> &middot; <a href="i18n/README.zh-CN.md">简体中文</a> &middot; <a href="i18n/README.ja.md">日本語</a></sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/stats-dark.svg">
    <img src="assets/readme/stats-light.svg" width="880" alt="Chisle versus the same model with no ruleset, on Sonnet 5.5: 39% fewer billed output tokens (Opus 5.5: 49%, Haiku 4.5: 9%), answers 43% shorter (Opus 5.5: 50%, Haiku 4.5: 39%), oversized tool output 48% smaller, accuracy 156 of 156, the same as the bare model.">
  </picture>
</p>

<p align="center"><b>Shorter answers than caveman and ponytail. No accuracy lost.</b></p>

```bash
npx chisle
```

<p align="center">
  <a href="https://buymeacoffee.com/jaypokale3b">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme/strip-dark.svg">
      <img src="assets/readme/strip-light.svg" width="880" alt="Chisle is free. Its benchmarks aren't. Saved you tokens? Buy me a coffee.">
    </picture>
  </a>
</p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/race-dark.svg">
    <img src="assets/readme/race-light.svg" width="880" alt="Same prompt, four rulesets, visible answer tokens, mean of 3 runs: Chisle 515, ponytail 672, caveman 667, no ruleset 1,081. Chisle is 52% shorter than no ruleset.">
  </picture>
</p>

<details>
<summary><b>See both answers</b></summary>
<br>

The prompt: *"Implement an order state machine covering created, paid, shipped, delivered, cancelled and refunded, with the legal transitions enforced and invalid ones rejected."* Excerpts from the verbatim committed answers in [`raw-314-direct/large-s2`](benchmarks/results/raw-314-direct/large-s2/):

<table>
<tr><th align="left" width="50%">no ruleset: 132 lines, 1,307 answer tokens</th><th align="left" width="50%">Chisle: 60 lines, 577 answer tokens</th></tr>
<tr valign="top"><td>

```python
class StateTransition:
    """Defines valid state transitions"""
    from_state: OrderState
    to_states: Set[OrderState]

class OrderStateMachine:
    # Define all valid transitions
    TRANSITIONS = {
        OrderState.CREATED: {OrderState.PAID, OrderState.CANCELLED},
        …
    }
    def __init__(self, order_id: str):
        …
        self.state_history = [(OrderState.CREATED, datetime.now())]
    def can_transition(self, target_state: OrderState) -> bool:
    def transition(self, target_state: OrderState) -> bool:
        """
        Attempt to transition to target_state.
        Returns True if successful, False if invalid.
        """
    def get_valid_transitions(self) -> Set[OrderState]:
```

…plus a `StateTransition` class nothing uses, example usage and tests, and "Key Design Decisions", "Why these transitions" and "Features" sections.

</td><td>

```python
class OrderStateMachine:
    VALID_TRANSITIONS: Dict[OrderState, Set[OrderState]] = {
        OrderState.CREATED: {OrderState.PAID, OrderState.CANCELLED},
        OrderState.PAID: {OrderState.SHIPPED, OrderState.REFUNDED, OrderState.CANCELLED},
        …
    }
    def transition(self, target: OrderState) -> None:
        if target not in self.VALID_TRANSITIONS[self.state]:
            raise ValueError(
                f"Invalid transition: {self.state.value} → {target.value}"
            )
        self.state = target
```

Then a short example and a five-line list of the transitions.

</td></tr>
</table>

</details>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-opus.svg">
    <img src="assets/benchmark-opus-light.svg" width="860" alt="Claude Code with Opus 5.5, 39 answers (13 prompts, 3 runs) in one session, billed output tokens as percent of the same model with no ruleset: caveman 86%, ponytail 58%, Chisle 51%.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-sonnet.svg">
    <img src="assets/benchmark-sonnet-light.svg" width="860" alt="Claude Code with Sonnet 5.5, 39 answers (13 prompts, 3 runs) in one session, billed output tokens as percent of the same model with no ruleset: caveman 78%, ponytail 73%, Chisle 61%.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark.svg">
    <img src="assets/benchmark-light.svg" width="860" alt="Claude Code with Haiku 4.5, the same prompts: caveman 96%, ponytail 115%, Chisle 91%. On Haiku every ruleset adds hidden thinking, which eats most of the shorter answers.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-terminal.svg">
    <img src="assets/benchmark-terminal-light.svg" width="860" alt="Terminal output Claude reads across 37 shell commands, as percent of the raw output: no ruleset 100%, caveman 100%, ponytail 100% (rulesets only, they never touch tool output), Chisle 28%.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-cost.svg">
    <img src="assets/benchmark-cost-light.svg" width="860" alt="Total cost of four real agent tasks with noisy commands (fix a failing npm test, add a feature that keeps a 391-test suite green, find a bug in a large commit, find the two commits that turned a release red), as percent of the same agent with no ruleset, no RTK in any arm, each ruleset's own cached prompt not counted: caveman 108%, ponytail 103%, Chisle 73%. Every run fixed its task.">
  </picture>
</p>

<p align="center"><sub><b>One task with everything at once</b> (<code>releasered</code>): tests pass at the <code>v2.0.0</code> tag and fail six commits later, from two unrelated bugs. The agent runs a 517-test suite (27k-char log), reads the history and the diff since the tag, fixes two files and reruns until green. Cost as % of no ruleset, cached ruleset prompts not counted, no RTK; every run fixed both bugs.</sub></p>

<div align="center">
<table>
<tr><th></th><th>Haiku 4.5 (5 runs)</th><th>Sonnet 5.5 (3 runs)</th><th>Opus 5.5 (3 runs)</th></tr>
<tr><td>no ruleset</td><td>100%</td><td>100%</td><td>100%</td></tr>
<tr><td>caveman</td><td>97%</td><td>94%</td><td>97%</td></tr>
<tr><td>ponytail</td><td>102%</td><td>104%</td><td>102%</td></tr>
<tr><td><b>Chisle</b></td><td><b>61%</b></td><td><b>88%</b></td><td><b>81%</b></td></tr>
</table>
</div>

<p align="center"><sub>Every raw transcript is committed, losses included. <a href="docs/benchmarks.md">Method and data</a> · <a href="https://jaypokale.me/writing/chisle-benchmarks-it-loses">why we publish the losses</a></sub></p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/trim-dark.svg">
    <img src="assets/readme/trim-light.svg" width="880" alt="Animated illustration of the Chisle tool-output compressor: raw npm test output with colour codes, six identical lines and 172 passing lines becomes a short version with the codes stripped, the repeats collapsed, the middle elided with the full output saved to a file, and the failing test and its error kept.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/filters-dark.svg">
    <img src="assets/readme/filters-light.svg" width="880" alt="Command-aware filters on real output, raw characters to what Claude reads: npm test 19,374 → 445 (−98%), a failing npm test 16,107 → 309 (−98%), git status 485 → 92 (−81%), git log -n 15 6,561 → 3,784 (−42%). Across 37 commands Claude reads 28% of the raw output with Chisle, 100% with caveman or ponytail.">
  </picture>
</p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/ladder-dark.svg">
    <img src="assets/readme/ladder-light.svg" width="880" alt="The Chisle efficiency ladder. Before writing code, stop at the first rung that holds: 1 does this need to exist at all, 2 already in this codebase, 3 does the stdlib do it, 4 a native platform feature, 5 an already-installed dependency, 6 can it be one line, 7 only then the minimum code that works.">
  </picture>
</p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/install-dark.svg">
    <img src="assets/readme/install-light.svg" width="880" alt="Animated terminal: npx chisle detects Claude Code, Gemini CLI, Codex, OpenCode, Copilot CLI and Cursor, installs into each, and prints Done.">
  </picture>
</p>

<details>
<summary><b>Other ways to install</b></summary>
<br>

```bash
# Claude Code plugin marketplace
claude plugin marketplace add JayPokale/Chisle
claude plugin install chisle@chisle

# curl
curl -fsSL https://raw.githubusercontent.com/JayPokale/Chisle/main/install.sh | bash
```

```powershell
# Windows
irm https://raw.githubusercontent.com/JayPokale/Chisle/main/install.ps1 | iex
```

Per-agent setup, upgrading and config: [docs/usage.md](docs/usage.md).

</details>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/commands-dark.svg">
    <img src="assets/readme/commands-light.svg" width="880" alt="Cheat sheet: npx chisle wires every agent; --dry-run previews; --uninstall puts everything back; /chisle off pauses it; /chisle-review finds over-engineering; /chisle-audit finds bloated code and prose; npx chisle tools shows tool schemas you pay for but never use; npx chisle mcp wrap trims MCP output in any agent.">
  </picture>
</p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <a href="https://www.star-history.com/?repos=JayPokale%2FChisle&type=date&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=jaypokale%2Fchisle&type=date&legend=top-left&theme=dark">
      <img src="https://api.star-history.com/svg?repos=jaypokale%2Fchisle&type=date&legend=top-left" width="800" alt="GitHub stars over time">
    </picture>
  </a>
</p>

<p align="center"><img src="assets/readme/line.svg" width="100%" height="4" alt=""></p>

<p align="center">
  <a href="https://buymeacoffee.com/jaypokale3b">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme/support-dark.svg">
      <img src="assets/readme/support-light.svg" width="880" alt="Chisle is free. Its benchmarks aren't. Every benchmark run costs real API money. Saved you tokens? Buy me a coffee.">
    </picture>
  </a>
</p>

<p align="center"><a href="https://github.com/sponsors/JayPokale">💖 Sponsor on GitHub</a> (monthly or one-time) · <a href="https://buymeacoffee.com/jaypokale3b">☕ Buy me a coffee</a></p>

<p align="center"><a href="https://github.com/JayPokale/Chisle/stargazers">⭐ Star the repo</a>: it costs zero tokens. · <a href="https://github.com/JayPokale">Follow @JayPokale</a> for more tools.</p>

<p align="center"><sub>Also by me: a free <a href="https://jaypokale.me/n8n-workflow-checker">n8n workflow checker</a> that finds broken references and leaked keys in your workflows, in the browser.</sub></p>

<p align="center">
  <a href="https://github.com/JayPokale/Chisle/graphs/contributors"><img src="https://contrib.rocks/image?repo=JayPokale/Chisle" alt="Contributors"></a>
</p>

<p align="center"><sub><a href="LICENSE">MIT</a> · <a href="CONTRIBUTING.md">Contributing</a> · Began as a merge of <a href="https://github.com/JuliusBrussee/caveman">caveman</a> and <a href="https://github.com/DietrichGebert/ponytail">ponytail</a> (<a href="NOTICE">notices</a>) · Command filters follow <a href="https://github.com/rtk-ai/rtk">RTK</a>'s design</sub></p>
