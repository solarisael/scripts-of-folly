# A timeline with several viewpoints

[Manual](README.md) · [Current reader](reader.md) · [Ordered effects on the web](ordered-effects.md)

**Design proposal.** The [qualification API](#qualification-api) is available separately.
The examples do not add keywords to [the manuscript grammar](writing.md) or change version 1 bookmarks.

In [The Shell](../examples/book/shore.md), the reader returns to a question after opening a letter.
Now imagine that a friend tells the reader about the letter first.
The author wants the reader to recognize the envelope. The question must still wait for the reader to break the seal.

Today, [the Rust reader](../crates/folly-runtime/src/lib.rs) flattens chapters into a list of passages.
It supports turns, a jump by passage ID and a set of discovered facts.
The [version 1 bookmark](reader.md#save-and-restore) stores the book, passage and sorted facts.
It cannot reconstruct how or when the reader acquired a fact. A jump to a passage does not select a viewpoint.

## Keep three orders separate

| Order | What it records | Example |
| --- | --- | --- |
| Story time | When events occur in the world | Two people hear the same bell at the same instant. |
| Reading order | How the author connects passages | The reader follows one person, then returns to the bell with the other. |
| Acquisition order | What this reader did in this playthrough | The reader deduces the source of the bell before seeing it. |

Use stable IDs for the work, event, passage, piece, viewpoint and fact. Keep titles, file paths and sort positions out of these identities.
An event can have several passages. A passage can refer to an event without advancing time.
Use an explicit relation for simultaneous events. Equal positions alone do not identify the same event.

```mermaid
flowchart LR
    A[Before the bell] --> B[The bell rings]
    B --> C[After the bell]
    B --> D[Shared sentence]
    D --> E[Listener: a warning]
    D --> F[Keeper: a signal]
    E --> G[Shared closing line]
    F --> G
```

A viewpoint is an authored account of the world at an event. It can contain a mistake.
The reader can understand the mistake while the character still believes it.
Switching viewpoints keeps the event fixed. Moving to an earlier event restores that character's earlier knowledge.
Neither operation erases the reader's discoveries.

## Resolve a passage

1. Take the work revision, passage, event, active viewpoint and playthrough history. The host supplies only permitted material and available choices.
2. Check that the selected viewpoint exists for this event. Keep the previous view on an invalid selection.
3. Visit the ordered pieces of the passage. Emit shared prose once. Evaluate each alternative against the same inputs.
4. Select one matching alternative or its declared fallback. Distinguish an omitted piece from a visible piece with ordinary ink.
5. Return the text, actions, effect descriptions and navigation choices. Keep the same result when the host disables graphics.

A chapter with one account needs no viewpoint controls. A chapter with several accounts can share most of its pieces.
An author can require discoveries from two viewpoints while the reader uses a third.
Keep **available viewpoints**, **active viewpoint** and **viewpoints actually visited** separate.
Opening a selector must not count as a visit.

For a group of alternatives, reject overlapping conditions unless the author resolves the overlap explicitly.
Never use file order to settle an ambiguity. Reject missing IDs and impossible entry requirements before publication.
A loop that permits a return visit is valid. A pair of discoveries that each require the other, with no entry path, is not.

## Record how the reader knows

Record each accepted acquisition with its fact, method, source, viewpoint where relevant and order in the playthrough.
Use a stable event identity to ignore retries. Use the order of accepted events, not a device clock or a chapter number.
Keep earlier evidence when the reader acquires more. The methods have no universal rank or mandatory sequence.

| Method | Evidence in the story |
| --- | --- |
| Rumored | The reader receives an unverified account. |
| Learned | The reader receives information from another source, such as an approved shared clue. |
| Deduced | The reader completes an authored inference from specified evidence. |
| Witnessed | The reader performs or encounters the specified event in this playthrough. |
| Understood | The reader meets the author's conditions for an interpretation. |
| Revealed | A specified revelation gives the reader the information directly. |

A rule can ask whether the reader knows a fact by any method or require a particular method.
An author must define the action that counts as evidence. The engine cannot detect a private thought or a spoiler outside the book.
A witness can still misunderstand an event. Two accounts can disagree. Keep the claims and their sources distinct.

### Qualification

Each fact has a hierarchy. Use the default unless the author supplies a replacement for that fact.
Read each row from left to right. Each method also qualifies for itself.

| Actual method | Also qualifies directly for |
| --- | --- |
| Rumored | None |
| Learned | Rumored |
| Deduced | Learned |
| Witnessed | Learned |
| Understood | Deduced and Witnessed |
| Revealed | Learned |

Follow these relations through all levels. Reject cycles and unknown methods.
A replacement can add methods, remove relations or leave methods independent.
For example, a revelation can identify the sender without qualifying as a deduction.

**At least Learned** accepts a witness under the default rules.
**Specifically Learned** requires an actual report. A witness who received a report earlier satisfies both.
**Specifically Witnessed** requires the reader's own experience, even when Understood qualifies for **At least Witnessed**.

Inheritance affects qualification only. It does not create history, require earlier steps, select between alternatives or grant access.
Compare actual acquisitions when a condition asks which event came first.
Keep the hierarchy with the work revision. Changing one fact must not change the meaning of another.

When checking reachability, include every method that can satisfy the condition.
An independent way to qualify can break a dependency loop. Failure to find a route is not proof that no route exists.

### Qualification API

Pass the actual events for one fact in acquisition order. Keep the source and any other evidence on each event.
The first qualifying event supplies the explanation. No match returns `null`.

```js
import { compile_law } from "scripts-of-folly/qualification";

const qualifies = compile_law({ mode: "at-least", method: "Learned" });
const history = [{ method: "Witnessed", source: "shore" }];
const result = qualifies(history);
// result.event is the shore event. result.path is ["Witnessed", "Learned"].
```

Use `mode: "specifically"` to require the actual method.
Omit `hierarchy` or set it to `null` for `DEFAULT_HIERARCHY`.
For a replacement, list all methods and their direct relations, for example `{ Learned: [], Witnessed: ["Learned"], Revealed: [] }`.
Compile a new Law when the author changes the relations. Keep the original history.

### Example: the letter

These are proposed rule descriptions. The current [letter](../examples/book/letter.md) uses a single fact.

| Condition | Result on the shore |
| --- | --- |
| No evidence about the letter | Show the question in plain text. |
| Learned about the letter and has not witnessed the seal breaking | Add a hint about the envelope. Keep the question plain. |
| Witnessed the seal breaking | Apply Whisper to the question. Omit the hint. |
| Deduced the sender before witnessing the seal breaking | After both events, add a separate acknowledgment. |

The last rule compares the first qualifying acquisitions. It needs both events in strict order.
A second deduction after the seal opens cannot change which event came first.
A rule can also test the history **at** an event. For example, record whether the reader had received a clue before opening the envelope.
Accepting a clue tomorrow must not change how the reader first opened it.

## Host and editor contract

| Owner | Input and result |
| --- | --- |
| Authoring tool | Turn selections and rules into stable references. Preserve shared prose and separate alternatives. |
| Compiler | Check references, conditions, supported features and paths. Report the source location of a conflict. |
| Narrative runtime | Apply an accepted action once. Resolve the view for the new state. Explain the decision to an authorized preview. |
| Host | Own identity, storage, sharing, evidence checks and permission. Supply a safe view of protected resources. |
| Renderer | Paint the selected materials. Never issue a discovery from a draw or a successful texture upload. |

Use the same rules for a passage, a reference entry and an editor preview. Keep domain names and account services outside Folly.
The editor may ask why a piece is absent. Its explanation can identify the missing acquisition and its source.
Do not expose that trace to a public reader if it reveals protected information.

The sample downloads all chapters. A condition in that sample can conceal a surprise, not a secret.
The host must withhold restricted text, metadata and assets before any browser code receives them.
A local save is never proof of permission. A host may accept a shared discovery as Learned without accepting the sender's Witnessed evidence.

## Compatibility and checks

Keep linear manuscripts and their fact checks valid. Introduce a new version for richer state.
An old fact can satisfy its original presence test. It has no evidence for a particular method or order.
If a revision needs such evidence, require an explicit migration or preserve the old playthrough. Never invent a witness.

Use the following cases to check the design before release:

- Read the same event through two viewpoints in either order. Shared text occurs once. Each character keeps the knowledge for that event.
- Move a chapter in reading order. Restore by stable ID. The event and acquisition order stay unchanged.
- Compare Learn then Witness with Witness then Learn. Both keep both records. Only the first qualifies for a prior clue.
- Compare Deduce then Witness with Witness then Deduce. Only the first earns the acknowledgment. A retry adds no evidence.
- Restore a save, switch viewpoints and deliver an old response last. Only the current view can replace the passage.
- Refuse an invalid rule, missing reference or unsupported save without changing the last valid state.

Open decisions include manuscript syntax, the representation of time, the save encoding and how to report reachability for large histories.
The examples specify outcomes independently of those choices.
