# Guardrail contract

This document is the public contract for Hufu's declarative orchestration slots and its zero-shell guardrails. Rules are data. The engine evaluates them. A rule never carries a shell command, a JavaScript body, or a model prompt.

The machine-readable form is [`schemas/guardrail.schema.json`](../schemas/guardrail.schema.json) (`$id`: `https://hufu-agy.example/schemas/guardrail.schema.json`, JSON Schema draft 2020-12). `validateGuardrailRule()` rejects anything outside that closed set.

## Six declarative orchestration slots

Parallel work is compiled through six declarative slots. The first four are selectable golden templates in `src/slots.ts`. The last two are shared bindings every template uses. None of the six embeds a script.

| # | Slot | What it declares |
|---|---|---|
| 1 | `std-feature-dual` | Ordinary features. `allowed_files` must be explicit and physically disjoint inside one wave. Two reviewers must differ from the author family and from each other. Dual review, parallel cap 4, ports from 3100 step 10, SSH overflow allowed. |
| 2 | `safe-refactor-guard` | Refactors. The write set is the module under change and its direct tests, and `verify_commands` is required. Dual review, parallel cap 2, ports from 3400 step 5, no SSH overflow. |
| 3 | `parallel-test-fill` | Tests only. Each task owns one port. Single review, parallel cap 6, ports from 3200 step 7, SSH overflow allowed. |
| 4 | `triage-race-3x` | Three disjoint attempts at the same diagnosis. Read-only diagnosis must not declare a production write set. Dual review, parallel cap 3, ports from 3300 step 1, SSH overflow allowed. |
| 5 | Wave DAG | `depends_on` levels tasks into waves. A dependency cycle is `dep_cycle`. Tasks in the same wave must have disjoint `allowed_files` (an empty write set overlaps everything). Case folding follows the target worktree. |
| 6 | `slot_port` | Each ticket receives `port_base + index * port_stride`, stored as meta `slot_port:<ticket_id>`. Listeners in verification use that port only. An unknown template id fails closed as `unknown_slot`. |

Yellow and red host zones shrink local seats and, when the template allows it, suggest SSH overflow. The compiler does not rewrite a ticket's declared host or wave.

## Zero-shell guardrail contract

A guardrail rule is one JSON object with `schema_version: 1`, a `gate_id`, a `phase`, a `mode`, and exactly one predicate. Extra keys are rejected. Phases are `pre_dispatch`, `pre_review`, `pre_merge`, and `post_outcome`. Modes are `advisory` and `enforce`.

### `requires_check`

Fields: `file_globs`, `check_id`.

If no changed path matches the globs, the rule allows the phase. Otherwise a trusted check with that `check_id` must be present. At `pre_dispatch`, `declared` or `passed` is enough. Later phases require `passed`. A missing check advises; it does not invent a command to run.

### ReDoS-safe regular expressions

`diff_regex_forbid` and `verify_output_regex_forbid` carry a single `regex` of at most 160 characters and no raw newline. `safeGuardrailRegex()` rejects the pattern before it is compiled:

- nested quantifiers, quantified groups that themselves contain a quantifier or an alternation
- adjacent repeated atoms
- ranged quantifiers such as `{n,m}`
- backreferences and lookbehind
- more than one unbounded quantifier (`*`, `+`) or more than four optional quantifiers (`?`) in the whole pattern

A pattern that fails this check, or that exceeds the line budget, does not hard-block. The decision is `unknown` (`unsafe_regex` or `oversized_line`). Diff rules read added lines only. `^` and `$` bind to the real line. A single line longer than 16,384 characters, or a batch whose scanned characters exceed 262,144, is not evaluated. An explicit hit on a line that was evaluated still counts.

### `same_error_fingerprint_escalate`

Field: `threshold` (integer, minimum 2).

The fingerprint is the first 12 hex characters of SHA-256 over the normalized error text. The same fingerprint on at least `threshold` distinct revisions escalates and records `exclude_family` as the current author family, so the next attempt leaves that family. Missing error text or revision yields `unknown`, not a block.

### Digest authorization binding

`enforce` is a request, not a switch. It becomes the effective mode only when every check below passes. Any failure keeps `effective_mode` at `advisory` and records `enforcement_reason`:

| Reason | Meaning |
|---|---|
| `capsule_unavailable` | No capsule is bound to the decision |
| `draft_capsule` | The capsule is still a draft |
| `zero_sample` | `verified_saves + false_alarms` is 0 |
| `affinity_tripped` | The capsule's false-alarm floor has tripped |
| `guardrail_mismatch` | The capsule's stored rule is not this rule |
| `missing_attestation` | No Ed25519 DSSE attestation |
| `public_key_unavailable` | The repo public key cannot be read. The evaluator does not create one |
| signature failure | The attestation does not match the capsule body (`content_mismatch` and related reasons) |
| `authorization_missing` | No matching enforce grant for this digest |

The content digest is the SHA-256 hex of the capsule body (`capsuleContentDigest`). An enforce grant is an authorization row whose `repo` equals the trust repo, whose `capsule_digest` equals that digest, and whose `mode` is `enforce`. A grant for another repo, another digest, or advisory mode does not authorize a hard block.

An advise result is promoted to `block` only when `effective_mode` is `enforce`. Escalate and unknown are never rewritten into a block.

## `advisory` to `enforce`

1. New and unproven rules stay `advisory`. They can warn. They cannot stop a merge or a review by themselves.
2. A later settled outcome may count one sample. `recordGuardrailOutcome()` accepts only evidence that is already decided and that matches the same ticket, revision, and 40-character `HEAD` SHA. Independent review evidence must name a reviewer family different from the author family. A human `approve_override` is the other accepted evidence kind. The caller-supplied author family is not the source of independence; the host record is.
3. `verified_save` is supported by a failing independent review of the guarded change. `false_alarm` is supported by a passing review or by an explicit human approval. The outcome journal is idempotent per ticket, revision, head, digest, and gate.
4. After at least one counted sample, a signed capsule whose digest is listed in the repo's enforce authorizations may hard-block.
5. If affinity later trips, an enforce rule is written back to `advisory` and its attestation is dropped. It must be re-signed and re-authorized before it can block again.

## Zero-sample rule

A capsule with no verified save and no false alarm is `zero_sample`. The engine must not hard-block on it, even when the rule says `enforce`, the signature is valid, and a digest grant is present. The same refusal applies to drafts. Absence of evidence is not permission to stop delivery.

## What this contract does not do

Guardrail evaluation does not spawn a shell, does not read live credentials, and does not treat a prompt as a gate. Clean-room `verify_commands` remain a separate, explicit ticket field. Infrastructure misses (`ENOENT`, timeout) are `verify_infra` experience for the orchestrator. They are not model failures and they are not this contract's hard block.
