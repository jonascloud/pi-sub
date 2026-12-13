# 0007 — Bounded report cache

Status: Accepted

## Decision

### Current result, execution evidence and delivery

The task keeps up to 2 KiB of the current answer and up to 240 bytes of error, measured in UTF-8 including omission markers. This result is independent of description length, JSON formatting and cache eviction. Inspect it by task ID without starting a process. Asking the same session a new question supersedes the result ([0002](0002-process-lifetime-and-interruption.md)).

Capture a separate immutable report of the saved answer, error and task metadata. A redirection that only queues more work produces no observable result or report. Inspection exposes the report reference. Waits and automatic messages send complete small replies, a 512-byte preview for longer ones, and direct references for failures and shortened answers. Acceptance confirms just the task ID and status. Operator stop notifications include final report IDs.

Limit the serialized handoff to 8 KiB independently of the eight UI diagnostic rows. Cache an oversized handoff in its original order before marking delivery. A wait keeps its ordered states and only new updates. In the overview, cover new questions, failures, operator holds and successful findings in that order. Explicit inspection can also preview previous outcomes; distinguish those from new deliveries ([0003](0003-messages-not-child-ui.md)).

Reserve short prefixes (up to 128 bytes) before expanding them. Charge serialized bytes, including escapes and references. Prefer a complete answer when no more expensive than a linked preview. Skip a finding that cannot fit rather than hiding smaller findings behind it. Count omitted findings too.

### Lifetime

One parent runtime owns a FIFO cache of 16 MiB of serialized UTF-8 payloads. Reads do not refresh it. The limit does not cover JavaScript heap, native history, task results, journals or spill files. A single report larger than the cache lives in a private temporary file until teardown.

Protect a pending report through the first turn in which the parent can act on its delivery. A handoff in turn N may race with other workers writing reports before or during N+1. Displace protected reports to disk rather than dropping them. If caching a batch would evict one of its references, spill the batch instead. At N+2, buffered reports become ordinary FIFO entries again; remove displaced copies on the next insertion that does not reference them. Reinspection never renews protection. Superseded, undelivered results also leave protection on this schedule.

Task removal does not remove reports. Evicted references fail explicitly with “Report no longer available”; they are not silently recreated. The batch is a frozen handoff, not a permanent archive of the reports it links to.

`sub_result({report, offset?, limit?})` takes no task arguments. Paging returns plain text and the next offset without starting a child execution. Offsets are zero-based UTF-8 byte boundaries; the limit is in bytes, defaults to 4096 and is between 4 and 4096 inclusive.

Child journals remain volatile native files in a private temporary workspace; the root session uses its direct session files. On session switch, fork/clone, reload or orderly shutdown, owned processes close and final usage is captured before workspace disposal. Reopening a saved conversation does not restore tasks or reports. Delivered inline text remains ordinary conversation history. Hard crashes may leave temporary files.

## Rationale

Bounded handoffs keep model context and report payload retention predictable without discarding access to full reports while cached. Explicit expiration makes the cache a working-data mechanism, not an archive. Spill files avoid rejecting a single report larger than the memory budget; they can grow until teardown.
