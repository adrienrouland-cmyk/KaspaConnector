// packages/demo-gateway/src/state.ts
import {
  applyBatchClaimAccounting,
  batchLaneAccounting,
  parseBatchLaneAmount,
  parseSompiString,
  sha256Hex
} from "@kaspa-x402/core";
import {
  durableByteLength,
  durableOpenRecordBytes,
  exactTransitionScope,
  prepareExactTransition,
  assertPaymentIdentifierAvailable,
  assertPaymentIdentifierCompletion,
  transitionPaymentIdentifierReservation,
  assertServerChannelLineageConsistency,
  assertServerCovenantLineageExtension,
  assertServerCovenantJournalExtension,
  sameCovenantLineage,
  assertBatchDepositTransition,
  assertBatchHandlerResultTransition,
  batchSettlementAttemptIsReadyToCommit,
  batchSettlementAttemptsMatch,
  claimAttemptsMatch,
  exactHeadMatchesSelection,
  normalizeBatchSettlementAttempt,
  normalizeClaimAttempt
} from "@kaspa-x402/server";
var MAX_RATE_SCOPES_PER_WINDOW = 1024;
var MAX_PUBLIC_ADMISSION_LEASES = 256;
var MAX_PUBLIC_ADMISSION_TTL_MS = 10 * 60 * 1e3;
var MAX_PNN_EVIDENCE_RECORD_BYTES = 64 * 1024;
var MAX_PNN_EVIDENCE_RECORDS = 4096;
var MAX_PNN_EVIDENCE_TOTAL_BYTES = 64 * 1024 * 1024;
var GATEWAY_COORDINATION_DOMAIN = "demo-gateway-state:v1.0.0-rc.2";
var DEFAULT_DURABLE_STATE_LIMITS = {
  maxRecords: 1e4,
  maxBytes: 512 * 1024 * 1024,
  maxRecordsPerPayer: 1e3,
  maxExactHeads: 256,
  terminalRetentionMs: 24 * 60 * 60 * 1e3
};
var GatewayLedger = class {
  coordinationScope = "deployment-wide";
  coordinationDomain = GATEWAY_COORDINATION_DOMAIN;
  #storage;
  #limits;
  #now;
  constructor(storage, options = {}) {
    this.#storage = storage;
    this.#limits = { ...DEFAULT_DURABLE_STATE_LIMITS, ...options.limits };
    this.#now = options.now ?? Date.now;
    assertDurableStateLimits(this.#limits);
  }
  async loadPnnEvidence(transactionId) {
    assertPnnTransactionId(transactionId);
    return cloneOrUndefined(await this.#storage.get(`pnn-evidence:${transactionId}`));
  }
  async recordPnnCheckpoint(checkpoint, signal) {
    signal?.throwIfAborted();
    assertPnnTransactionId(checkpoint.blockHash);
    const bucket = BigInt(checkpoint.daaScore) / 300n;
    await this.#storage.transaction(async (txn) => {
      signal?.throwIfAborted();
      const quote = await txn.get("pnn-quote-observation");
      if (!quote || BigInt(checkpoint.daaScore) >= BigInt(quote.daaScore)) {
        await txn.put("pnn-quote-observation", { daaScore: checkpoint.daaScore, observedAt: Date.now() });
      }
      const checkpoints = await txn.get("pnn-discovery-checkpoints") ?? [];
      const index = checkpoints.findIndex((item) => BigInt(item.daaScore) / 300n === bucket);
      if (index >= 0) {
        if (BigInt(checkpoints[index].daaScore) <= BigInt(checkpoint.daaScore)) {
          signal?.throwIfAborted();
          return;
        }
        checkpoints[index] = checkpoint;
      } else checkpoints.push(checkpoint);
      checkpoints.sort((a, b) => BigInt(a.daaScore) < BigInt(b.daaScore) ? -1 : 1);
      await txn.put("pnn-discovery-checkpoints", checkpoints.slice(-128));
      signal?.throwIfAborted();
    });
  }
  async loadRecentPnnDaaScore(nowMs, maxAgeMs = 30 * 6e4, signal) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 || maxAgeMs > 30 * 6e4)
      throw new Error("cached PNN DAA maximum age is invalid");
    const quote = await this.#storage.get("pnn-quote-observation");
    signal?.throwIfAborted();
    if (!quote || !Number.isSafeInteger(quote.observedAt) || quote.observedAt > nowMs || nowMs - quote.observedAt > maxAgeMs)
      return void 0;
    return parseSompiString(quote.daaScore).toString();
  }
  async findPnnCheckpointBefore(daaScore) {
    const checkpoints = await this.#storage.get("pnn-discovery-checkpoints") ?? [];
    return cloneOrUndefined(checkpoints.reverse().find((item) => BigInt(item.daaScore) < BigInt(daaScore)));
  }
  async savePnnEvidence(record, signal) {
    signal?.throwIfAborted();
    await this.#storage.transaction(async (txn) => {
      signal?.throwIfAborted();
      const owner = await txn.get(exactAttemptKey(record.transactionId));
      if (!owner) throw new Error("PNN evidence has no durable exact settlement owner");
      if (!await txn.get(`pnn-evidence:${record.transactionId}`))
        throw new Error("PNN evidence has no atomic settlement claim");
      await this.#putPnnEvidence(txn, record, false);
      signal?.throwIfAborted();
    });
  }
  async #putPnnEvidence(txn, record, reserveForClaim) {
    assertPnnTransactionId(record.transactionId);
    const bytes = durableByteLength(record);
    if (bytes > MAX_PNN_EVIDENCE_RECORD_BYTES)
      throw new Error("PNN evidence exceeds the record byte limit");
    const key = `pnn-evidence:${record.transactionId}`;
    const reservationKey = `pnn-evidence-reservation:${record.transactionId}`;
    const current = await txn.get(key);
    if (current?.origins && JSON.stringify(current.origins) !== JSON.stringify(record.origins))
      throw new Error("PNN receipt conflicts with its durable funding snapshot");
    const currentReservation = await txn.get(reservationKey);
    if (currentReservation !== void 0 && (!Number.isSafeInteger(currentReservation) || currentReservation < 0 || currentReservation > MAX_PNN_EVIDENCE_RECORD_BYTES))
      throw new Error("PNN evidence reservation is invalid");
    const budget = await txn.get("pnn-evidence:budget") ?? { records: 0, bytes: 0, reservedBytes: 0 };
    assertPnnEvidenceBudget(budget);
    const nextReservation = reserveForClaim || currentReservation !== void 0 ? MAX_PNN_EVIDENCE_RECORD_BYTES - bytes : 0;
    const next = {
      records: budget.records + (current ? 0 : 1),
      bytes: budget.bytes - (current ? durableByteLength(current) : 0) + bytes,
      reservedBytes: budget.reservedBytes - (currentReservation ?? 0) + nextReservation
    };
    if (next.records > MAX_PNN_EVIDENCE_RECORDS || next.bytes + next.reservedBytes > MAX_PNN_EVIDENCE_TOTAL_BYTES)
      throw new Error("PNN evidence capacity exhausted");
    assertPnnEvidenceBudget(next);
    await txn.put(key, clone(record));
    if (reserveForClaim || currentReservation !== void 0)
      await txn.put(reservationKey, nextReservation);
    await txn.put("pnn-evidence:budget", next);
  }
  async #finishPnnEvidenceClaim(txn, transactionId, abandoned) {
    const reservationKey = `pnn-evidence-reservation:${transactionId}`;
    const reservedBytes = await txn.get(reservationKey);
    if (reservedBytes === void 0) return;
    if (!Number.isSafeInteger(reservedBytes) || reservedBytes < 0 || reservedBytes > MAX_PNN_EVIDENCE_RECORD_BYTES)
      throw new Error("PNN evidence reservation is invalid");
    const key = `pnn-evidence:${transactionId}`;
    const record = await txn.get(key);
    if (!record) throw new Error("claimed PNN evidence is missing");
    const budget = await txn.get("pnn-evidence:budget");
    if (!budget) throw new Error("PNN evidence budget is missing");
    assertPnnEvidenceBudget(budget);
    const next = {
      records: budget.records - (abandoned ? 1 : 0),
      bytes: budget.bytes - (abandoned ? durableByteLength(record) : 0),
      reservedBytes: budget.reservedBytes - reservedBytes
    };
    assertPnnEvidenceBudget(next);
    await txn.put("pnn-evidence:budget", next);
    await txn.delete(reservationKey);
    if (abandoned) await txn.delete(key);
  }
  async loadChannel(channelId) {
    return cloneOrUndefined(
      await this.#storage.get(channelKey(channelId))
    );
  }
  async registerChannel(channel) {
    await this.#storage.transaction(async (txn) => {
      const existing = await txn.get(
        channelKey(channel.channelId)
      );
      if (existing) {
        if (stableJson(existing) !== stableJson(channel))
          throw new Error("existing channel state cannot be replaced");
        return;
      }
      await putChannel(txn, channel);
    });
  }
  async retireChannel(channelId, leaseId, expected) {
    await this.#storage.transaction(async (txn) => {
      const channel = await txn.get(channelKey(channelId));
      if (!channel) return;
      const lease = await requireChannelOperation(txn, channelId, leaseId);
      if (lease.kind !== "retirement" || !sameChannelSnapshot(channel, expected) || !sameChannelSnapshot(channel, lease.expected))
        throw new Error("channel state changed before retirement");
      if (channel.status === "refunded" || channel.lineage.currentHead === null) {
        throw new Error("terminal refunded channel cannot be retired");
      }
      const retired = {
        ...clone(channel),
        version: incrementVersion(channel.version),
        status: "retired"
      };
      assertServerChannelLineageConsistency(retired);
      await txn.put(channelKey(channelId), retired);
      await deleteChannelOperation(txn, lease);
    });
  }
  async claimChannelOperation(input) {
    const lease = normalizeChannelOperationLease(input);
    return this.#storage.transaction(async (txn) => {
      const existing = await txn.get(
        channelOperationKey(lease.channelId)
      );
      if (existing) {
        if (!channelOperationLeasesMatch(existing, lease))
          throw new Error(
            "channel already has a conflicting durable operation"
          );
        return { lease: clone(existing), created: false };
      }
      const current = await txn.get(
        channelKey(lease.channelId)
      );
      if (!sameChannelSnapshot(current, lease.expected))
        throw new Error("channel state changed before operation claim");
      await putChannelOperation(txn, lease);
      return { lease: clone(lease), created: true };
    });
  }
  async loadChannelOperation(channelId) {
    return cloneOrUndefined(
      await this.#storage.get(
        channelOperationKey(channelId)
      )
    );
  }
  async abandonChannelOperation(leaseId, _reason, observedAt) {
    assertIsoDate(observedAt, "channel operation abandonment time");
    await this.#storage.transaction(async (txn) => {
      const channelId = await txn.get(
        channelOperationLeaseKey(leaseId)
      );
      if (!channelId) return;
      const lease = await requireChannelOperation(txn, channelId, leaseId);
      if (lease.status !== "reserved")
        throw new Error("uncertain channel operation cannot be abandoned");
      if (await txn.get(openBatchAttemptKey(channelId)) || await txn.get(openClaimKey(channelId)))
        throw new Error(
          "attempt-owned channel operation must use its safe abandon path"
        );
      await deleteChannelOperation(txn, lease);
    });
  }
  async listChannels() {
    return Array.from(
      (await this.#storage.list({ prefix: "channel:" })).values()
    ).map(clone);
  }
  async applyCovenantLineage(expected, channel, leaseId) {
    await this.#storage.transaction(async (txn) => {
      const current = await txn.get(
        channelKey(expected.channelId)
      );
      if (!sameChannelSnapshot(current, expected)) {
        throw new Error("channel state changed before covenant lineage apply");
      }
      const lease = await requireChannelOperation(
        txn,
        expected.channelId,
        leaseId
      );
      if (lease.kind !== "refund" && lease.kind !== "recovery" || !sameChannelSnapshot(lease.expected, expected))
        throw new Error(
          "covenant lineage apply does not own the channel snapshot"
        );
      if (await txn.get(openBatchAttemptKey(expected.channelId)) || await txn.get(openClaimKey(expected.channelId)))
        throw new Error(
          "channel has an open attempt during covenant lineage apply"
        );
      assertServerCovenantLineageExtension(expected, channel);
      await putChannel(txn, channel);
      await deleteChannelOperation(txn, lease);
    });
  }
  async loadCommitment(commitmentId) {
    return cloneOrUndefined(
      await this.#storage.get(
        commitmentKey(commitmentId)
      )
    );
  }
  async claimBatchSettlement(input) {
    const attempt = normalizeBatchSettlementAttempt(input);
    await this.#storage.transaction(
      (txn) => pruneTerminalDurableBudgets(txn, this.#limits, this.#now())
    );
    return this.#storage.transaction(async (txn) => {
      const existing = await txn.get(
        batchAttemptKey(attempt.attemptId)
      );
      if (existing) {
        if (!batchSettlementAttemptsMatch(existing, attempt)) {
          throw new Error(
            "batch payment is already claimed for a different request"
          );
        }
        return { attempt: clone(existing), created: false };
      }
      const current = await txn.get(
        channelKey(attempt.channelId)
      );
      const transition = attempt.channelTransition;
      if (transition) {
        if (!sameChannelSnapshot(current, transition.previous))
          throw new Error("channel state changed before deposit transition");
        if (!sameChannelSnapshot(transition.next, attempt.expected))
          throw new Error("deposit transition does not match attempt snapshot");
        assertBatchDepositTransition(
          transition.previous,
          transition.next,
          attempt.operationKind
        );
      } else if (!sameChannelSnapshot(current, attempt.expected)) {
        throw new Error("channel state changed before batch settlement claim");
      }
      const openAttemptId = await txn.get(
        openBatchAttemptKey(attempt.channelId)
      );
      if (openAttemptId) {
        const open = await txn.get(
          batchAttemptKey(openAttemptId)
        );
        if (open?.status === "pending") {
          throw new Error("channel already has a pending batch settlement");
        }
        await txn.delete(openBatchAttemptKey(attempt.channelId));
      }
      if (await txn.get(channelOperationKey(attempt.channelId)))
        throw new Error("channel already has a conflicting durable operation");
      await assertPaymentIdentifierClaimAvailable(
        txn,
        attempt.paymentIdentifier
      );
      await reclaimSafelyReleasedPaymentIdentifier(
        txn,
        attempt.paymentIdentifier
      );
      await admitDurableBudget(txn, this.#limits, this.#now(), {
        key: `batch:${attempt.attemptId}`,
        kind: "batch",
        attemptId: attempt.attemptId,
        payerId: attempt.payerId,
        bytes: durableOpenRecordBytes(attempt),
        ...attempt.paymentIdentifier ? { paymentIdentifier: attempt.paymentIdentifier.id } : {}
      });
      if (transition) await putChannel(txn, transition.next);
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "reserve",
        observedAt: attempt.createdAt
      });
      await txn.put(batchAttemptKey(attempt.attemptId), clone(attempt));
      await txn.put(openBatchAttemptKey(attempt.channelId), attempt.attemptId);
      await putChannelOperation(txn, {
        leaseId: attempt.attemptId,
        channelId: attempt.channelId,
        covenantId: attempt.covenantId,
        kind: attempt.operationKind,
        expected: clone(attempt.expected),
        status: "reserved",
        createdAt: attempt.createdAt,
        updatedAt: attempt.updatedAt
      });
      return { attempt: clone(attempt), created: true };
    });
  }
  async loadBatchSettlementAttempt(attemptId) {
    return cloneOrUndefined(
      await this.#storage.get(
        batchAttemptKey(attemptId)
      )
    );
  }
  async beginBatchHandler(attemptId, startedAt) {
    return this.#storage.transaction(async (txn) => {
      const attempt = await requireBatchAttempt(txn, attemptId);
      if (attempt.status !== "pending" || attempt.handlerStartedAt)
        return false;
      assertIsoDate(startedAt, "batch handler start time");
      await txn.put(batchAttemptKey(attempt.attemptId), {
        ...attempt,
        handlerStartedAt: startedAt,
        updatedAt: startedAt
      });
      await updateChannelOperation(txn, attempt.channelId, attempt.attemptId, {
        status: "pending",
        updatedAt: startedAt
      });
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "update",
        update: {
          status: "pending",
          updatedAt: startedAt
        }
      });
      return true;
    });
  }
  async resetBatchHandlerBeforeExecution(attemptId, startedAt) {
    return this.#storage.transaction(async (txn) => {
      const attempt = await requireBatchAttempt(txn, attemptId);
      if (attempt.status !== "pending" || attempt.handlerStartedAt !== startedAt || attempt.handlerResult || attempt.recoveryReason) return false;
      const updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      await txn.put(batchAttemptKey(attempt.attemptId), {
        ...attempt,
        handlerStartedAt: void 0,
        updatedAt
      });
      await updateChannelOperation(txn, attempt.channelId, attempt.attemptId, {
        status: "reserved",
        recoveryReason: void 0,
        updatedAt
      });
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "update",
        update: {
          status: "reserved",
          recoveryReason: void 0,
          updatedAt
        }
      });
      return true;
    });
  }
  async recordBatchHandlerResult(attemptId, result, completedAt) {
    await this.#storage.transaction(async (txn) => {
      const attempt = await requireBatchAttempt(txn, attemptId);
      assertBatchHandlerResultTransition(attempt, result, completedAt);
      if (attempt.handlerResult) return;
      await txn.put(batchAttemptKey(attempt.attemptId), {
        ...attempt,
        handlerResult: clone(result),
        handlerCompletedAt: completedAt,
        recoveryReason: void 0,
        updatedAt: completedAt
      });
      await updateChannelOperation(txn, attempt.channelId, attempt.attemptId, {
        status: "pending",
        recoveryReason: void 0,
        updatedAt: completedAt
      });
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "update",
        update: {
          status: "pending",
          recoveryReason: void 0,
          updatedAt: completedAt
        }
      });
    });
  }
  async markBatchHandlerRecoveryRequired(attemptId, reason, observedAt) {
    await this.#storage.transaction(async (txn) => {
      const attempt = await requireBatchAttempt(txn, attemptId);
      if (attempt.status !== "pending" || !attempt.handlerStartedAt || attempt.handlerResult) {
        throw new Error("batch handler is not awaiting recovery");
      }
      assertIsoDate(observedAt, "batch handler recovery time");
      await txn.put(batchAttemptKey(attempt.attemptId), {
        ...attempt,
        recoveryReason: reason,
        updatedAt: observedAt
      });
      await updateChannelOperation(txn, attempt.channelId, attempt.attemptId, {
        status: "recovery-required",
        recoveryReason: reason,
        updatedAt: observedAt
      });
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "update",
        update: {
          status: "recovery-required",
          recoveryReason: reason,
          updatedAt: observedAt
        }
      });
    });
  }
  async abandonBatchSettlement(attemptId, reason, observedAt) {
    assertIsoDate(observedAt, "batch settlement abandonment time");
    await this.#storage.transaction(async (txn) => {
      const attempt = await requireBatchAttempt(txn, attemptId);
      if (attempt.status !== "pending" || attempt.handlerStartedAt || attempt.handlerResult || attempt.recoveryReason)
        throw new Error(
          "uncertain or completed batch settlement cannot be abandoned"
        );
      const lease = await requireChannelOperation(
        txn,
        attempt.channelId,
        attempt.attemptId
      );
      await txn.delete(batchAttemptKey(attempt.attemptId));
      await txn.delete(openBatchAttemptKey(attempt.channelId));
      await deleteChannelOperation(txn, lease);
      await applyPaymentIdentifierTransition(txn, attempt.paymentIdentifier, {
        kind: "release",
        reason,
        observedAt,
        allowPending: false
      });
      if (attempt.paymentIdentifier) {
        await terminalizeDurableBudget(
          txn,
          `batch:${attempt.attemptId}`,
          durableByteLength({
            paymentIdentifierReservation: await txn.get(
              paymentIdentifierReservationKey(attempt.paymentIdentifier.id)
            )
          }),
          this.#now(),
          void 0,
          attempt.paymentIdentifier.id,
          true
        );
      } else {
        await deleteDurableBudget(txn, `batch:${attempt.attemptId}`);
      }
    });
  }
  async loadPaymentIdentifier(id) {
    return cloneOrUndefined(
      await this.#storage.get(
        paymentIdentifierKey(id)
      )
    );
  }
  async loadPaymentIdentifierReservation(id) {
    return cloneOrUndefined(
      await this.#storage.get(
        paymentIdentifierReservationKey(id)
      )
    );
  }
  async loadExactPayment(transactionId) {
    return cloneOrUndefined(
      await this.#storage.get(
        exactPaymentKey(transactionId)
      )
    );
  }
  async registerExactHead(input) {
    return this.#applyExactTransition({ kind: "register-head", args: [input] });
  }
  async loadExactHead(headId) {
    return cloneOrUndefined(
      await this.#storage.get(exactHeadKey(headId))
    );
  }
  async recordExactHeadOfferObservation(head) {
    await this.#storage.transaction(async (txn) => {
      const current = await txn.get(exactHeadKey(head.headId));
      if (!current || current.status !== "available" || head.status !== "available" || current.headId.toLowerCase() !== head.headId.toLowerCase() || current.version !== head.version || stableJson(current.currentOutpoint) !== stableJson(head.currentOutpoint) || current.currentAmount !== head.currentAmount || current.scriptPublicKey.toLowerCase() !== head.scriptPublicKey.toLowerCase() || current.redeemScript.toLowerCase() !== head.redeemScript.toLowerCase() || current.additiveThresholdSompi !== head.additiveThresholdSompi)
        throw new Error("verified exact head changed before offer observation");
      await txn.put(`exact-head-offer-observation:${head.headId.toLowerCase()}`, {
        snapshot: stableJson(current),
        observedAt: this.#now()
      });
    });
  }
  async hasRecentExactHeadOfferObservation(headId, nowMs, signal) {
    signal?.throwIfAborted();
    return this.#storage.transaction(async (txn) => {
      const head = await txn.get(exactHeadKey(headId));
      const observation = await txn.get(
        `exact-head-offer-observation:${headId.toLowerCase()}`
      );
      signal?.throwIfAborted();
      return !!head && head.status === "available" && !!observation && observation.snapshot === stableJson(head) && Number.isSafeInteger(observation.observedAt) && observation.observedAt <= nowMs && nowMs - observation.observedAt <= 30 * 6e4;
    });
  }
  async listExactHeads() {
    return Array.from(
      (await this.#storage.list({ prefix: "exact-head:" })).values()
    ).map(clone).sort((left, right) => left.headId.localeCompare(right.headId));
  }
  async exactHeadStats(signal) {
    signal?.throwIfAborted();
    return this.#storage.transaction(async (txn) => {
      const stats = await loadOrRebuildExactHeadStats(txn);
      signal?.throwIfAborted();
      await txn.put(exactHeadStatsKey(), stats);
      return clone(stats);
    });
  }
  async selectExactHead(request, signal) {
    signal?.throwIfAborted();
    return this.#storage.transaction(async (txn) => {
      const range = exactHeadSelectionIndexRange(request);
      const indexed = await txn.list({
        prefix: range.prefix,
        start: range.start,
        end: range.end,
        limit: EXACT_HEAD_SELECTION_WINDOW
      });
      signal?.throwIfAborted();
      const candidates = [];
      for (const entry of indexed.values()) {
        const head = await txn.get(exactHeadKey(entry.headId));
        signal?.throwIfAborted();
        if (head && exactHeadMatchesSelection(head, request)) {
          candidates.push(head);
        }
      }
      if (candidates.length === 0) return void 0;
      const index = Number(
        BigInt(`0x${request.selectionKey}`) % BigInt(candidates.length)
      );
      return clone(candidates[index]);
    });
  }
  async claimExactSettlement(input) {
    return this.#applyExactTransition({ kind: "claim", args: [input] });
  }
  async claimExactSettlementWithEvidence(input, receipt, signal) {
    if (receipt.transactionId !== input.transactionId)
      throw new Error("PNN evidence does not match exact settlement claim");
    return this.#applyExactTransition({ kind: "claim", args: [input] }, receipt, signal);
  }
  async loadExactSettlementAttempt(transactionId) {
    return cloneOrUndefined(
      await this.#storage.get(
        exactAttemptKey(transactionId)
      )
    );
  }
  async recordExactSettlementBroadcast(transactionId, finality, observedAt) {
    await this.#applyExactTransition({
      kind: "broadcast",
      args: [transactionId, finality, observedAt]
    });
  }
  async acceptExactSettlement(transactionId, finality, observedAt) {
    await this.#applyExactTransition({
      kind: "accept",
      args: [transactionId, finality, observedAt]
    });
  }
  async beginExactHandler(transactionId, startedAt) {
    return this.#applyExactTransition({
      kind: "begin-handler",
      args: [transactionId, startedAt]
    });
  }
  async resetExactHandlerBeforeExecution(transactionId, startedAt) {
    return this.#applyExactTransition({
      kind: "reset-handler",
      args: [transactionId, startedAt]
    });
  }
  async recordExactHandlerResult(transactionId, result, completedAt) {
    await this.#applyExactTransition({
      kind: "record-result",
      args: [transactionId, result, completedAt]
    });
  }
  async markExactHandlerRecoveryRequired(transactionId, reason, observedAt) {
    await this.#applyExactTransition({
      kind: "recovery",
      args: [transactionId, reason, observedAt]
    });
  }
  async abandonExactSettlement(transactionId, reason, observedAt) {
    await this.#applyExactTransition({
      kind: "abandon",
      args: [transactionId, reason, observedAt]
    });
  }
  async markExactHeadUnavailable(input) {
    return this.#applyExactTransition({
      kind: "unavailable-head",
      args: [input]
    });
  }
  async applyExactHeadLineage(input) {
    return this.#applyExactTransition({ kind: "lineage", args: [input] });
  }
  async #applyExactTransition(command, evidence, signal) {
    signal?.throwIfAborted();
    command = clone(command);
    const initial = exactTransitionScope(command);
    if (command.kind === "claim") {
      await this.#storage.transaction(
        (txn) => pruneTerminalDurableBudgets(txn, this.#limits, this.#now())
      );
    }
    return this.#storage.transaction(async (txn) => {
      const attempt = initial.transactionId ? await txn.get(
        exactAttemptKey(initial.transactionId)
      ) : void 0;
      const scope = exactTransitionScope(command, attempt);
      const snapshot = {
        now: (/* @__PURE__ */ new Date()).toISOString(),
        attempt,
        head: scope.headId ? await txn.get(exactHeadKey(scope.headId)) : void 0,
        payment: scope.transactionId ? await txn.get(
          exactPaymentKey(scope.transactionId)
        ) : void 0,
        identifier: scope.identifierId ? await txn.get(
          paymentIdentifierKey(scope.identifierId)
        ) : void 0,
        reservation: scope.identifierId ? await txn.get(
          paymentIdentifierReservationKey(scope.identifierId)
        ) : void 0
      };
      if (command.kind === "register-head" && !snapshot.head) {
        snapshot.heads = Array.from(
          (await txn.list({ prefix: "exact-head:" })).values()
        );
        snapshot.maxHeads = this.#limits.maxExactHeads;
      }
      const changes = prepareExactTransition(command, snapshot);
      if (evidence && changes.attempt)
        await this.#putPnnEvidence(txn, evidence, true);
      const budget = changes.budget;
      if (budget?.kind === "admit") {
        const next = budget.attempt;
        await reclaimSafelyReleasedPaymentIdentifier(
          txn,
          next.paymentIdentifier
        );
        await admitDurableBudget(txn, this.#limits, this.#now(), {
          key: `exact:${next.transactionId}`,
          kind: "exact",
          attemptId: next.transactionId,
          payerId: next.payerId,
          bytes: budget.bytes,
          ...next.paymentIdentifier ? { paymentIdentifier: next.paymentIdentifier.id } : {}
        });
      }
      if (changes.head) await putExactHead(txn, snapshot.head, changes.head);
      if (changes.reservation)
        await txn.put(
          paymentIdentifierReservationKey(changes.reservation.id),
          clone(changes.reservation)
        );
      if (changes.identifier)
        await txn.put(
          paymentIdentifierKey(changes.identifier.id),
          clone(changes.identifier)
        );
      if (changes.payment)
        await txn.put(
          exactPaymentKey(changes.payment.transactionId),
          clone(changes.payment)
        );
      if (changes.attempt === null)
        await txn.delete(exactAttemptKey(changes.transactionId));
      else if (changes.attempt)
        await txn.put(
          exactAttemptKey(changes.attempt.transactionId),
          clone(changes.attempt)
        );
      if (command.kind === "commit" || command.kind === "abandon")
        await this.#finishPnnEvidenceClaim(
          txn,
          changes.transactionId,
          changes.attempt === null
        );
      if (budget?.kind === "terminal") {
        await terminalizeDurableBudget(
          txn,
          `exact:${budget.transactionId}`,
          budget.bytes,
          this.#now(),
          void 0,
          budget.identifierId,
          budget.safelyReleased
        );
      } else if (budget?.kind === "delete")
        await deleteDurableBudget(txn, `exact:${budget.transactionId}`);
      signal?.throwIfAborted();
      return changes.result;
    });
  }
  async commitSettlement(record) {
    await this.#storage.transaction(async (txn) => {
      const current = await txn.get(
        channelKey(record.expected.channelId)
      );
      if (!matchesExpectedChannel(current, record.expected)) {
        throw new Error("channel state changed before settlement commit");
      }
      const attempt = await txn.get(
        batchAttemptKey(record.batchAttemptId)
      );
      if (!batchSettlementAttemptIsReadyToCommit(attempt, record)) {
        throw new Error("batch settlement attempt is not ready to apply");
      }
      const lease = await requireChannelOperation(
        txn,
        attempt.channelId,
        attempt.attemptId
      );
      if (lease.kind !== attempt.operationKind || lease.status !== "pending" && lease.status !== "recovery-required")
        throw new Error("batch settlement does not own the channel operation");
      assertSettlementTransition(current, record.channel, record.commitment);
      await assertCompletedPaymentIdentifier(
        txn,
        attempt,
        record.paymentIdentifier
      );
      await txn.put(
        commitmentKey(record.commitment.commitmentId),
        clone(record.commitment)
      );
      if (record.paymentIdentifier) {
        await txn.put(
          paymentIdentifierKey(record.paymentIdentifier.id),
          clone(record.paymentIdentifier)
        );
        await applyPaymentIdentifierTransition(
          txn,
          attempt.paymentIdentifier,
          { kind: "complete", observedAt: attempt.updatedAt }
        );
      }
      await putChannel(txn, record.channel);
      const {
        handlerResult: _handlerResult,
        handlerCompletedAt: _handlerCompletedAt,
        channelTransition: _channelTransition,
        ...compactAttempt
      } = attempt;
      const appliedAttempt = {
        ...compactAttempt,
        status: "applied",
        recoveryReason: void 0,
        commitmentId: record.commitment.commitmentId,
        completedPaymentIdentifier: record.paymentIdentifier?.id,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await txn.put(batchAttemptKey(attempt.attemptId), appliedAttempt);
      await txn.delete(openBatchAttemptKey(attempt.channelId));
      await deleteChannelOperation(txn, lease);
      await terminalizeDurableBudget(
        txn,
        `batch:${attempt.attemptId}`,
        durableByteLength({
          attempt: appliedAttempt,
          commitment: record.commitment,
          paymentIdentifier: record.paymentIdentifier
        }),
        this.#now(),
        record.commitment.commitmentId,
        record.paymentIdentifier?.id
      );
    });
  }
  async commitExactPayment(record) {
    await this.#applyExactTransition({ kind: "commit", args: [record] });
  }
  async loadOpenClaimAttempt(channelId) {
    const attemptId = await this.#storage.get(openClaimKey(channelId));
    return attemptId ? cloneOrUndefined(
      await this.#storage.get(
        claimAttemptKey(attemptId)
      )
    ) : void 0;
  }
  async saveClaimAttempt(record) {
    await this.#storage.transaction(async (txn) => {
      const existing = await txn.get(
        claimAttemptKey(record.attemptId)
      );
      const attempt = normalizeClaimAttempt(record, existing);
      const openAttemptId = await txn.get(
        openClaimKey(attempt.channelId)
      );
      if (openAttemptId && openAttemptId !== attempt.attemptId) {
        const open = await txn.get(
          claimAttemptKey(openAttemptId)
        );
        if (open && open.status !== "applied")
          throw new Error("claim attempt is already pending");
      }
      const lease = await requireChannelOperation(
        txn,
        attempt.channelId,
        attempt.operationLeaseId
      );
      if (lease.kind !== "claim" || !sameChannelSnapshot(lease.expected, attempt.expected))
        throw new Error("claim attempt does not own the channel snapshot");
      await txn.put(claimAttemptKey(attempt.attemptId), attempt);
      await txn.put(openClaimKey(attempt.channelId), attempt.attemptId);
      await updateChannelOperation(
        txn,
        attempt.channelId,
        attempt.operationLeaseId,
        { status: "pending", updatedAt: (/* @__PURE__ */ new Date()).toISOString() }
      );
    });
  }
  async applyClaimAttempt(channel, attempt) {
    await this.#storage.transaction(async (txn) => {
      const currentAttempt = await txn.get(
        claimAttemptKey(attempt.attemptId)
      );
      if (!currentAttempt || currentAttempt.status !== "accepted" || attempt.status !== "accepted" || !claimAttemptsMatch(currentAttempt, attempt)) {
        throw new Error(
          "claim apply must match the persisted accepted attempt"
        );
      }
      const lease = await requireChannelOperation(
        txn,
        currentAttempt.channelId,
        currentAttempt.operationLeaseId
      );
      if (lease.kind !== "claim")
        throw new Error("claim apply does not own the channel operation");
      const currentChannel = await txn.get(
        channelKey(channel.channelId)
      );
      if (!sameChannelSnapshot(currentChannel, currentAttempt.expected) || !sameChannelSnapshot(currentChannel, lease.expected)) {
        throw new Error("channel state changed before claim apply");
      }
      assertClaimTransition(currentChannel, channel, currentAttempt);
      await putChannel(txn, channel);
      await txn.put(claimAttemptKey(currentAttempt.attemptId), {
        ...clone(currentAttempt),
        status: "applied"
      });
      await txn.delete(openClaimKey(currentAttempt.channelId));
      await deleteChannelOperation(txn, lease);
    });
  }
  async abandonClaimAttempt(attemptId) {
    await this.#storage.transaction(async (txn) => {
      const current = await txn.get(
        claimAttemptKey(attemptId)
      );
      if (!current || current.status === "applied") return;
      if (current.status === "accepted")
        throw new Error("accepted claim attempt cannot be abandoned");
      const lease = await requireChannelOperation(
        txn,
        current.channelId,
        current.operationLeaseId
      );
      await txn.delete(claimAttemptKey(attemptId));
      await txn.delete(openClaimKey(current.channelId));
      await deleteChannelOperation(txn, lease);
    });
  }
  async acquireLock(key, token, nowMs, ttlMs) {
    return this.#storage.transaction(async (txn) => {
      const current = await txn.get(lockKey(key));
      if (current && current.token !== token && current.expiresAt > nowMs)
        return false;
      await txn.put(lockKey(key), { token, expiresAt: nowMs + ttlMs });
      return true;
    });
  }
  async releaseLock(key, token) {
    await this.#storage.transaction(async (txn) => {
      const current = await txn.get(lockKey(key));
      if (current?.token === token) await txn.delete(lockKey(key));
    });
  }
  async acquirePublicAdmission(token, callerKey, nowMs, globalLimit, callerLimit, ttlMs) {
    assertPublicAdmissionInput(token, callerKey, nowMs, globalLimit, callerLimit, ttlMs);
    return this.#storage.transaction(async (txn) => {
      const key = publicAdmissionKey();
      const stored = await txn.get(key);
      const leases = readPublicAdmissionLeases(stored);
      for (const [leaseToken, lease] of Object.entries(leases)) {
        if (lease.expiresAt <= nowMs) delete leases[leaseToken];
      }
      const existing = leases[token];
      if (existing) {
        if (existing.callerKey !== callerKey)
          throw new Error("public admission lease caller changed");
        existing.expiresAt = nowMs + ttlMs;
        await txn.put(key, { leases });
        return { allowed: true, active: Object.keys(leases).length };
      }
      const active = Object.keys(leases).length;
      const callerLeases = Object.values(leases).filter(
        (lease) => lease.callerKey === callerKey
      );
      if (callerLeases.length >= callerLimit) {
        return {
          allowed: false,
          active,
          reason: "caller_concurrency_exceeded",
          retryAt: Math.min(...callerLeases.map((lease) => lease.expiresAt))
        };
      }
      if (active >= globalLimit) {
        return {
          allowed: false,
          active,
          reason: "global_concurrency_exceeded",
          retryAt: Math.min(
            ...Object.values(leases).map((lease) => lease.expiresAt)
          )
        };
      }
      leases[token] = { expiresAt: nowMs + ttlMs, callerKey };
      await txn.put(key, { leases });
      return { allowed: true, active: active + 1 };
    });
  }
  async renewPublicAdmission(token, callerKey, nowMs, ttlMs) {
    assertPublicAdmissionLeaseInput(token, callerKey, nowMs, ttlMs);
    return this.#storage.transaction(async (txn) => {
      const key = publicAdmissionKey();
      const leases = readPublicAdmissionLeases(
        await txn.get(key)
      );
      const existing = leases[token];
      if (!existing || existing.expiresAt <= nowMs) {
        if (existing) {
          delete leases[token];
          await txn.put(key, { leases });
        }
        return false;
      }
      if (existing.callerKey !== callerKey)
        throw new Error("public admission lease caller changed");
      existing.expiresAt = nowMs + ttlMs;
      await txn.put(key, { leases });
      return true;
    });
  }
  async releasePublicAdmission(token) {
    assertPublicAdmissionToken(token);
    await this.#storage.transaction(async (txn) => {
      const key = publicAdmissionKey();
      const stored = await txn.get(key);
      const leases = readPublicAdmissionLeases(stored);
      if (!leases[token]) return;
      delete leases[token];
      await txn.put(key, { leases });
    });
  }
  async checkRateLimit(scope, nowMs, limit, windowMs) {
    if (limit <= 0)
      return { allowed: true, count: 0, resetAt: nowMs + windowMs };
    const resetAt = Math.floor(nowMs / windowMs) * windowMs + windowMs;
    const key = rateWindowKey();
    const scopeHash = sha256Hex(scope);
    return this.#storage.transaction(async (txn) => {
      const stored = await txn.get(key);
      const current = stored && stored.resetAt >= resetAt ? stored : { resetAt, counts: {} };
      const previous = current.counts[scopeHash];
      if (previous === void 0 && Object.keys(current.counts).length >= MAX_RATE_SCOPES_PER_WINDOW) {
        return { allowed: false, count: limit + 1, resetAt: current.resetAt };
      }
      const count = (previous ?? 0) + 1;
      current.counts[scopeHash] = count;
      await txn.put(key, current);
      return { allowed: count <= limit, count, resetAt: current.resetAt };
    });
  }
  async resolveBatchRefundTimeoutDaa(currentDaa, refundDeltaDaa, minimumLeadDaa, signal) {
    signal?.throwIfAborted();
    const current = parseSompiString(currentDaa);
    const delta = parseSompiString(refundDeltaDaa);
    const minimumLead = parseSompiString(minimumLeadDaa);
    if (delta <= minimumLead)
      throw new Error("refund DAA delta must exceed minimum lead");
    const next = current + delta;
    return this.#storage.transaction(async (txn) => {
      const key = batchRefundTimeoutKey();
      const stored = await txn.get(key);
      signal?.throwIfAborted();
      if (stored !== void 0) {
        const timeout = parseSompiString(stored);
        if (current + minimumLead < timeout && timeout <= next)
          return timeout.toString();
      }
      await txn.put(key, next.toString());
      return next.toString();
    });
  }
  async loadCanaryReport() {
    return cloneOrUndefined(
      await this.#storage.get(canaryReportKey())
    );
  }
  async saveCanaryReport(report) {
    await this.#storage.put(canaryReportKey(), clone(report));
  }
  async incrementMetric(name, amount = 1) {
    await this.#storage.transaction(async (txn) => {
      const key = metricKey(name);
      const current = await txn.get(key) ?? 0;
      await txn.put(key, current + amount);
    });
  }
  async metrics() {
    const entries = await this.#storage.list({ prefix: "metric:" });
    const metrics = {};
    for (const [key, value] of entries)
      metrics[key.slice("metric:".length)] = value;
    return metrics;
  }
};
var DurableGatewayLockManager = class {
  coordinationScope = "deployment-wide";
  coordinationDomain = GATEWAY_COORDINATION_DOMAIN;
  #state;
  #ttlMs;
  constructor(state, ttlMs = 3e4) {
    this.#state = state;
    this.#ttlMs = ttlMs;
  }
  async runExclusive(channelId, fn) {
    const token = crypto.randomUUID();
    const started = Date.now();
    for (; ; ) {
      if (await this.#state.acquireLock(channelId, token, Date.now(), this.#ttlMs))
        break;
      if (Date.now() - started > this.#ttlMs)
        throw new Error("gateway lock acquisition timed out");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    let renewalInFlight = Promise.resolve();
    const renewal = setInterval(
      () => {
        renewalInFlight = renewalInFlight.then(
          () => this.#state.acquireLock(channelId, token, Date.now(), this.#ttlMs)
        ).then(() => void 0);
      },
      Math.max(50, Math.floor(this.#ttlMs / 3))
    );
    try {
      return await fn();
    } finally {
      clearInterval(renewal);
      await renewalInFlight.catch(() => void 0);
      await this.#state.releaseLock(channelId, token);
    }
  }
};
async function assertPaymentIdentifierClaimAvailable(txn, claim) {
  if (!claim) return;
  assertPaymentIdentifierAvailable(
    claim,
    await txn.get(
      paymentIdentifierReservationKey(claim.id)
    ),
    await txn.get(paymentIdentifierKey(claim.id))
  );
}
async function reclaimSafelyReleasedPaymentIdentifier(txn, claim) {
  if (!claim) return;
  const released = await txn.get(
    paymentIdentifierReservationKey(claim.id)
  );
  if (!released || released.status !== "safely-released") return;
  const budgetKey = `${released.paymentKind === "exact" ? "exact" : "batch"}:${released.ownerId}`;
  const budget = await txn.get(
    durableBudgetRecordKey(budgetKey)
  );
  if (budget?.safelyReleased) await deleteDurableBudget(txn, budgetKey);
  await txn.delete(paymentIdentifierReservationKey(claim.id));
}
async function applyPaymentIdentifierTransition(txn, claim, transition) {
  if (!claim) return;
  const next = transitionPaymentIdentifierReservation(
    claim,
    await txn.get(
      paymentIdentifierReservationKey(claim.id)
    ),
    transition
  );
  if (next) await txn.put(paymentIdentifierReservationKey(next.id), next);
}
async function assertCompletedPaymentIdentifier(txn, attempt, completed) {
  const claim = attempt?.paymentIdentifier;
  assertPaymentIdentifierCompletion(
    claim,
    completed,
    claim ? await txn.get(
      paymentIdentifierReservationKey(claim.id)
    ) : void 0,
    claim ? await txn.get(paymentIdentifierKey(claim.id)) : void 0
  );
}
async function putChannel(txn, channel) {
  assertServerChannelLineageConsistency(channel);
  const channelId = channel.channelId.toLowerCase();
  const covenantId = channel.covenantId.toLowerCase();
  const current = await txn.get(channelKey(channelId));
  if (current && current.covenantId.toLowerCase() !== covenantId) {
    throw new Error("channel covenant lineage cannot change");
  }
  const registeredChannelId = await txn.get(
    covenantChannelKey(covenantId)
  );
  if (registeredChannelId && registeredChannelId.toLowerCase() !== channelId) {
    throw new Error(
      "covenant lineage is already registered to another channel"
    );
  }
  await txn.put(covenantChannelKey(covenantId), channelId);
  await txn.put(channelKey(channelId), clone(channel));
}
function normalizeChannelOperationLease(input) {
  if (!isLowerHash32(input.leaseId) || !isLowerHash32(input.channelId) || !isNonzeroLowerHash32(input.covenantId))
    throw new Error(
      "channel operation identifiers must be canonical lowercase"
    );
  if (input.status !== "reserved")
    throw new Error("new channel operation must be reserved");
  if (input.kind !== "payment" && input.kind !== "deposit" && input.kind !== "top-up" && input.kind !== "claim" && input.kind !== "refund" && input.kind !== "recovery" && input.kind !== "retirement")
    throw new Error("channel operation kind is invalid");
  if (input.expected && (input.expected.channelId !== input.channelId || input.expected.covenantId !== input.covenantId))
    throw new Error("channel operation snapshot identity is inconsistent");
  assertIsoDate(input.createdAt, "channel operation creation time");
  assertIsoDate(input.updatedAt, "channel operation update time");
  return clone(input);
}
function channelOperationLeasesMatch(left, right) {
  return left.leaseId === right.leaseId && left.channelId === right.channelId && left.covenantId === right.covenantId && left.kind === right.kind && sameChannelSnapshot(left.expected, right.expected);
}
async function putChannelOperation(txn, lease) {
  await txn.put(channelOperationKey(lease.channelId), clone(lease));
  await txn.put(channelOperationLeaseKey(lease.leaseId), lease.channelId);
}
async function requireChannelOperation(txn, channelId, leaseId) {
  const lease = await txn.get(
    channelOperationKey(channelId)
  );
  if (!lease || lease.leaseId !== leaseId)
    throw new Error("channel operation lease was not found");
  return lease;
}
async function updateChannelOperation(txn, channelId, leaseId, update) {
  const lease = await requireChannelOperation(txn, channelId, leaseId);
  await txn.put(channelOperationKey(channelId), { ...lease, ...update });
}
async function deleteChannelOperation(txn, lease) {
  await txn.delete(channelOperationKey(lease.channelId));
  await txn.delete(channelOperationLeaseKey(lease.leaseId));
}
function assertSettlementTransition(previous, next, commitment) {
  assertImmutableChannelIdentity(previous, next);
  if (next.fundingAmount !== previous.fundingAmount || next.claimedCumulativeAmount !== previous.claimedCumulativeAmount || !sameOutpoint(next.activeOutpoint, previous.activeOutpoint) || next.activeScriptPublicKey.toLowerCase() !== previous.activeScriptPublicKey.toLowerCase() || parseBatchLaneAmount(next.chargedCumulativeAmount, "next charged amount") < parseBatchLaneAmount(
    previous.chargedCumulativeAmount,
    "previous charged amount"
  ) || parseBatchLaneAmount(next.signedMaxClaimable, "next signed ceiling") < parseBatchLaneAmount(
    previous.signedMaxClaimable,
    "previous signed ceiling"
  ) || next.lastCommitmentId !== commitment.commitmentId || next.version !== incrementVersion(previous.version) || !sameCovenantLineage(previous.lineage, next.lineage))
    throw new Error("settlement would roll back or replace channel state");
  batchLaneAccounting(next);
  assertServerChannelLineageConsistency(next);
}
function assertClaimTransition(previous, next, attempt) {
  assertImmutableChannelIdentity(previous, next);
  const expected = applyBatchClaimAccounting(previous, attempt.claimAmount);
  if (next.fundingAmount !== expected.fundingAmount || next.claimedCumulativeAmount !== expected.claimedCumulativeAmount || next.chargedCumulativeAmount !== previous.chargedCumulativeAmount || next.signedMaxClaimable !== previous.signedMaxClaimable || next.lastCommitmentId !== previous.lastCommitmentId || next.voucherSignature !== previous.voucherSignature || next.version !== incrementVersion(previous.version) || !attempt.continuationOutpoint || !sameOutpoint(next.activeOutpoint, attempt.continuationOutpoint) || next.activeScriptPublicKey.toLowerCase() !== attempt.continuationScriptPublicKey?.toLowerCase())
    throw new Error("claim transition is not the reserved monotonic successor");
  batchLaneAccounting(next);
  assertServerCovenantJournalExtension(previous, next);
}
function assertImmutableChannelIdentity(previous, next) {
  if (previous.channelId !== next.channelId || previous.covenantId.toLowerCase() !== next.covenantId.toLowerCase() || stableJson(previous.genesisEvidence) !== stableJson(next.genesisEvidence) || stableJson(previous.channelConfig) !== stableJson(next.channelConfig))
    throw new Error("channel immutable identity cannot change");
}
function sameChannelSnapshot(left, right) {
  if (left == null || right == null) return left == null && right == null;
  return stableJson(left) === stableJson(right);
}
function incrementVersion(version) {
  return (parseBatchLaneAmount(version, "channel version") + 1n).toString();
}
function matchesExpectedChannel(current, expected) {
  return sameChannelSnapshot(current, expected);
}
function channelKey(channelId) {
  return `channel:${channelId.toLowerCase()}`;
}
function covenantChannelKey(covenantId) {
  return `covenant-channel:${covenantId.toLowerCase()}`;
}
function commitmentKey(commitmentId) {
  return `commitment:${commitmentId.toLowerCase()}`;
}
function batchAttemptKey(attemptId) {
  return `batch-attempt:${attemptId.toLowerCase()}`;
}
function openBatchAttemptKey(channelId) {
  return `open-batch-attempt:${channelId.toLowerCase()}`;
}
function channelOperationKey(channelId) {
  return `channel-operation:${channelId.toLowerCase()}`;
}
function channelOperationLeaseKey(leaseId) {
  return `channel-operation-lease:${leaseId.toLowerCase()}`;
}
function exactPaymentKey(transactionId) {
  return `exact:${transactionId.toLowerCase()}`;
}
function exactHeadKey(headId) {
  return `exact-head:${headId.toLowerCase()}`;
}
function exactHeadStatsKey() {
  return "exact-head-stats";
}
var EXACT_HEAD_SELECTION_WINDOW = 32;
function exactHeadSelectionIndexPrefix(head) {
  const cohort = sha256Hex(
    JSON.stringify([
      head.network,
      head.payTo,
      head.scriptPublicKey.toLowerCase()
    ])
  );
  return `exact-head-select:${cohort}:`;
}
function exactHeadThresholdKey(value) {
  const encoded = parseSompiString(value).toString(16);
  if (encoded.length > 16)
    throw new Error("exact head selection amount exceeds uint64");
  return encoded.padStart(16, "0");
}
function exactHeadSelectionIndexKey(head) {
  return `${exactHeadSelectionIndexPrefix(head)}${exactHeadThresholdKey(
    head.additiveThresholdSompi
  )}:${head.headId.toLowerCase()}`;
}
function exactHeadSelectionIndexRange(request) {
  const prefix = exactHeadSelectionIndexPrefix({
    network: request.network,
    payTo: request.payTo,
    scriptPublicKey: request.payToScriptPublicKey
  });
  return {
    prefix,
    start: `${prefix}${exactHeadThresholdKey(
      request.minimumAdditiveThresholdSompi
    )}:`,
    // Durable Object list ranges are end-exclusive. `;` sorts directly after
    // the `:` separator, so all head ids at the maximum threshold are included.
    end: `${prefix}${exactHeadThresholdKey(request.amount)};`
  };
}
async function putExactHead(txn, previous, next) {
  const stats = await loadOrRebuildExactHeadStats(txn);
  if (!previous) {
    stats.total += 1;
    stats[next.status] += 1;
  } else if (previous.status !== next.status) {
    stats[previous.status] -= 1;
    stats[next.status] += 1;
  }
  if (previous?.status === "available") {
    await txn.delete(exactHeadSelectionIndexKey(previous));
  }
  await txn.put(exactHeadKey(next.headId), clone(next));
  if (next.status === "available") {
    await txn.put(
      exactHeadSelectionIndexKey(next),
      { headId: next.headId.toLowerCase() }
    );
  }
  await txn.put(exactHeadStatsKey(), stats);
}
async function loadOrRebuildExactHeadStats(txn) {
  const stored = await txn.get(exactHeadStatsKey());
  if (stored) return clone(stored);
  const stats = {
    total: 0,
    available: 0,
    claimed: 0,
    unavailable: 0,
    retired: 0
  };
  for (const head of (await txn.list({ prefix: "exact-head:" })).values()) {
    stats.total += 1;
    stats[head.status] += 1;
  }
  return stats;
}
function exactAttemptKey(transactionId) {
  return `exact-attempt:${transactionId.toLowerCase()}`;
}
function paymentIdentifierKey(id) {
  return `payment-identifier:${id}`;
}
function paymentIdentifierReservationKey(id) {
  return `payment-identifier-reservation:${id}`;
}
function durableBudgetMetaKey() {
  return "durable-budget:meta";
}
function durableBudgetQuotaMigrationKey() {
  return "durable-budget:migration:compacted-outside-active-quota-v1";
}
function durableBudgetRecordKey(key) {
  return `durable-budget:record:${key}`;
}
function durableBudgetTerminalKey(terminalAt, key) {
  return `durable-budget:terminal:${terminalAt.toString().padStart(16, "0")}:${sha256Hex(key)}`;
}
function claimAttemptKey(attemptId) {
  return `claim-attempt:${attemptId.toLowerCase()}`;
}
function openClaimKey(channelId) {
  return `open-claim:${channelId.toLowerCase()}`;
}
function lockKey(key) {
  return `lock:${key.toLowerCase()}`;
}
function rateWindowKey() {
  return "rate-window:active";
}
function publicAdmissionKey() {
  return "public-admission:v1";
}
function canaryReportKey() {
  return "canary:latest";
}
function batchRefundTimeoutKey() {
  return "batch:refund-timeout-daa";
}
function metricKey(name) {
  return `metric:${name}`;
}
function clone(value) {
  return structuredClone(value);
}
async function admitDurableBudget(txn, limits, _now, record) {
  if (await txn.get(durableBudgetRecordKey(record.key))) return;
  const meta = await txn.get(durableBudgetMetaKey()) ?? {
    records: 0,
    bytes: 0,
    payerCounts: {}
  };
  const payerKey = sha256Hex(record.payerId);
  const payerRecords = meta.payerCounts[payerKey] ?? 0;
  if (meta.records >= limits.maxRecords)
    throw new Error("durable protected-payment record limit exceeded");
  if (meta.bytes + record.bytes > limits.maxBytes)
    throw new Error("durable protected-payment byte limit exceeded");
  if (payerRecords >= limits.maxRecordsPerPayer)
    throw new Error("durable protected-payment per-payer limit exceeded");
  await txn.put(durableBudgetRecordKey(record.key), clone(record));
  await txn.put(durableBudgetMetaKey(), {
    records: meta.records + 1,
    bytes: meta.bytes + record.bytes,
    payerCounts: { ...meta.payerCounts, [payerKey]: payerRecords + 1 }
  });
}
async function terminalizeDurableBudget(txn, key, bytes, terminalAt, commitmentId, paymentIdentifier, safelyReleased = false) {
  const record = await txn.get(
    durableBudgetRecordKey(key)
  );
  if (!record) throw new Error("durable budget reservation is missing");
  if (bytes > record.bytes)
    throw new Error("durable terminal bundle exceeded its reserved byte quota");
  const meta = await txn.get(durableBudgetMetaKey());
  if (!meta) throw new Error("durable budget metadata is missing");
  await txn.put(durableBudgetRecordKey(key), {
    ...record,
    bytes,
    terminalAt,
    ...commitmentId ? { commitmentId } : {},
    ...paymentIdentifier ? { paymentIdentifier } : {},
    ...safelyReleased ? { safelyReleased: true } : {}
  });
  await txn.put(durableBudgetTerminalKey(terminalAt, key), key);
  await txn.put(durableBudgetMetaKey(), {
    ...meta,
    bytes: meta.bytes + bytes - record.bytes
  });
}
async function deleteDurableBudget(txn, key) {
  const record = await txn.get(
    durableBudgetRecordKey(key)
  );
  if (!record) return;
  const meta = await txn.get(durableBudgetMetaKey());
  if (!meta) throw new Error("durable budget metadata is missing");
  const payerKey = sha256Hex(record.payerId);
  const payerRecords = meta.payerCounts[payerKey] ?? 0;
  const payerCounts = { ...meta.payerCounts };
  if (payerRecords <= 1) delete payerCounts[payerKey];
  else payerCounts[payerKey] = payerRecords - 1;
  if (record.terminalAt !== void 0) {
    await txn.delete(durableBudgetTerminalKey(record.terminalAt, key));
  }
  await txn.delete(durableBudgetRecordKey(key));
  await txn.put(durableBudgetMetaKey(), {
    records: meta.records - 1,
    bytes: meta.bytes - record.bytes,
    payerCounts
  });
}
async function pruneTerminalDurableBudgets(txn, limits, now) {
  if (!await txn.get(durableBudgetQuotaMigrationKey())) {
    let start;
    while (true) {
      const legacyPage = await txn.list({
        prefix: "durable-budget:record:",
        ...start ? { start } : {},
        limit: 128
      });
      for (const record of legacyPage.values()) {
        if (record.compactedAt !== void 0) {
          await deleteDurableBudget(txn, record.key);
        }
      }
      if (legacyPage.size < 128) break;
      const lastKey = Array.from(legacyPage.keys()).at(-1);
      start = `${lastKey}\0`;
    }
    await txn.put(durableBudgetQuotaMigrationKey(), true);
  }
  const cutoff = now - limits.terminalRetentionMs;
  if (cutoff < 0) return;
  const prefix = "durable-budget:terminal:";
  const end = `${prefix}${(cutoff + 1).toString().padStart(16, "0")}`;
  const expired = await txn.list({ prefix, end, limit: 128 });
  for (const [terminalKey, key] of expired) {
    const record = await txn.get(
      durableBudgetRecordKey(key)
    );
    if (!record || record.terminalAt === void 0 || record.terminalAt > cutoff) {
      await txn.delete(terminalKey);
      continue;
    }
    if (record.safelyReleased) {
      if (record.paymentIdentifier) {
        const reservation = await txn.get(
          paymentIdentifierReservationKey(record.paymentIdentifier)
        );
        if (reservation?.status === "safely-released" && reservation.ownerId === record.attemptId) {
          await txn.delete(
            paymentIdentifierReservationKey(record.paymentIdentifier)
          );
        }
      }
      await deleteDurableBudget(txn, key);
      await txn.delete(terminalKey);
      continue;
    }
    if (record.kind === "batch") {
      await txn.delete(batchAttemptKey(record.attemptId));
      if (record.commitmentId) {
        const commitment = await txn.get(
          commitmentKey(record.commitmentId)
        );
        if (commitment)
          await txn.put(commitmentKey(record.commitmentId), {
            ...commitment,
            response: expiredReplayResponse()
          });
      }
    } else {
      await txn.delete(exactAttemptKey(record.attemptId));
      const payment = await txn.get(
        exactPaymentKey(record.attemptId)
      );
      if (payment)
        await txn.put(exactPaymentKey(record.attemptId), {
          ...payment,
          response: expiredReplayResponse()
        });
    }
    if (record.paymentIdentifier) {
      const paymentIdentifier = await txn.get(
        paymentIdentifierKey(record.paymentIdentifier)
      );
      if (paymentIdentifier)
        await txn.put(paymentIdentifierKey(record.paymentIdentifier), {
          ...paymentIdentifier,
          response: expiredReplayResponse()
        });
    }
    await deleteDurableBudget(txn, key);
  }
}
function expiredReplayResponse() {
  return {
    status: 409,
    headers: {},
    body: { error: "replay_record_retained" }
  };
}
function assertDurableStateLimits(limits) {
  for (const [value, label] of [
    [limits.maxRecords, "record limit"],
    [limits.maxBytes, "byte limit"],
    [limits.maxRecordsPerPayer, "per-payer record limit"],
    [limits.maxExactHeads, "exact head limit"],
    [limits.terminalRetentionMs, "terminal retention"]
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`durable state ${label} must be a positive safe integer`);
  }
}
function assertPublicAdmissionInput(token, callerKey, nowMs, globalLimit, callerLimit, ttlMs) {
  assertPublicAdmissionLeaseInput(token, callerKey, nowMs, ttlMs);
  if (!Number.isSafeInteger(globalLimit) || globalLimit < 1 || globalLimit > MAX_PUBLIC_ADMISSION_LEASES)
    throw new Error("public admission limit must be between 1 and 256");
  if (!Number.isSafeInteger(callerLimit) || callerLimit < 1 || callerLimit > globalLimit)
    throw new Error("public caller admission limit must be between 1 and global limit");
}
function assertPublicAdmissionLeaseInput(token, callerKey, nowMs, ttlMs) {
  assertPublicAdmissionToken(token);
  if (!/^[0-9a-f]{64}$/.test(callerKey))
    throw new Error("public admission caller key must be opaque hex");
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new Error(
      "public admission time must be a non-negative safe integer"
    );
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_PUBLIC_ADMISSION_TTL_MS)
    throw new Error("public admission TTL must be between 1 and 600000 ms");
  if (!Number.isSafeInteger(nowMs + ttlMs))
    throw new Error("public admission expiry must be a safe integer");
}
function assertPublicAdmissionToken(token) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    token
  ))
    throw new Error("public admission token must be a UUID");
}
function readPublicAdmissionLeases(state) {
  if (state === void 0) return {};
  if (!state || typeof state !== "object" || !state.leases || typeof state.leases !== "object")
    throw new Error("public admission state is invalid");
  const entries = Object.entries(state.leases);
  if (entries.length > MAX_PUBLIC_ADMISSION_LEASES)
    throw new Error("public admission state exceeds its lease limit");
  const leases = {};
  for (const [token, lease] of entries) {
    assertPublicAdmissionToken(token);
    if (!lease || !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt < 0 || typeof lease.callerKey !== "string" || !/^[0-9a-f]{64}$/.test(lease.callerKey))
      throw new Error("public admission lease is invalid");
    leases[token] = { expiresAt: lease.expiresAt, callerKey: lease.callerKey };
  }
  return leases;
}
function cloneOrUndefined(value) {
  return value === void 0 ? void 0 : clone(value);
}
async function requireBatchAttempt(txn, attemptId) {
  const attempt = await txn.get(
    batchAttemptKey(attemptId)
  );
  if (!attempt) throw new Error("batch settlement attempt was not found");
  return attempt;
}
function assertIsoDate(value, label) {
  if (Number.isNaN(Date.parse(value)))
    throw new Error(`${label} must be an ISO date string`);
}
function sameOutpoint(left, right) {
  return left.txid.toLowerCase() === right.txid.toLowerCase() && left.index === right.index;
}
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}
function isLowerHash32(value) {
  return /^[0-9a-f]{64}$/.test(value);
}
function isNonzeroLowerHash32(value) {
  return isLowerHash32(value) && !/^0{64}$/.test(value);
}
function assertPnnTransactionId(value) {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid PNN evidence transaction id");
}
function assertPnnEvidenceBudget(budget) {
  if (![budget.records, budget.bytes, budget.reservedBytes].every(
    (value) => Number.isSafeInteger(value) && value >= 0
  ) || budget.records > MAX_PNN_EVIDENCE_RECORDS || budget.bytes + budget.reservedBytes > MAX_PNN_EVIDENCE_TOTAL_BYTES)
    throw new Error("PNN evidence budget is invalid");
}

// protocol/packages/adapters/src/adapters.ts
import {
  applyCovenantSelectedChainUpdate,
  MAX_LINEAGE_REMOVED_BLOCKS,
  exactRequestAuthorizationDigest,
  exactRequestAuthorizationId,
  KaspaX402Error as KaspaX402Error2,
  assertMainnetAllowed,
  parseKaspaNetwork
} from "@kaspa-x402/core";
import {
  KIP10_EXACT_TRANSACTION_ENCODING,
  buildKip10AdditiveBorrowSignatureScript,
  calculateKaspaStorageMass,
  exactV0SchnorrSignatureEvidence,
  exactV0TransactionId,
  parseKip10AdditiveRedeemScript,
  payToScriptHashScript,
  serializedScriptPublicKey,
  transactionV1CovenantId,
  transactionV1Id,
  transactionV1SchnorrSignatureEvidence
} from "@kaspa-x402/covenant";

// protocol/packages/adapters/src/kaspa-native.ts
import { bytesToHex, hexToBytes, KaspaX402Error } from "@kaspa-x402/core";
import { schnorr } from "@noble/curves/secp256k1.js";
var CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
var CHECKSUM_LENGTH = 8;
var PREFIX_BY_NETWORK = {
  "kaspa:mainnet": "kaspa",
  "kaspa:testnet-10": "kaspatest"
};
var ADDRESS_VERSION_PUB_KEY = 0;
var ADDRESS_VERSION_PUB_KEY_ECDSA = 1;
var ADDRESS_VERSION_SCRIPT_HASH = 8;
var SCRIPT_PUBLIC_KEY_VERSION = 0;
var OP_DATA_32 = 32;
var OP_DATA_33 = 33;
var OP_EQUAL = 135;
var OP_BLAKE2B = 170;
var OP_CHECK_SIG_ECDSA = 171;
var OP_CHECK_SIG = 172;
function scriptPublicKeyForAddress(address, network) {
  const decoded = decodeAddress(address);
  const expectedPrefix = prefixForNetwork(network);
  if (decoded.prefix !== expectedPrefix) {
    throw new KaspaX402Error("invalid_kaspa_x402_network", `address prefix must be ${expectedPrefix}`);
  }
  switch (decoded.version) {
    case ADDRESS_VERSION_PUB_KEY:
      if (decoded.payload.byteLength !== 32) throw invalidAddress("pubkey payload must be 32 bytes");
      return serializeScriptPublicKey(Uint8Array.of(OP_DATA_32, ...decoded.payload, OP_CHECK_SIG));
    case ADDRESS_VERSION_PUB_KEY_ECDSA:
      if (decoded.payload.byteLength !== 33) throw invalidAddress("ECDSA pubkey payload must be 33 bytes");
      return serializeScriptPublicKey(Uint8Array.of(OP_DATA_33, ...decoded.payload, OP_CHECK_SIG_ECDSA));
    case ADDRESS_VERSION_SCRIPT_HASH:
      if (decoded.payload.byteLength !== 32) throw invalidAddress("script-hash payload must be 32 bytes");
      return serializeScriptPublicKey(Uint8Array.of(OP_BLAKE2B, OP_DATA_32, ...decoded.payload, OP_EQUAL));
    default:
      throw invalidAddress("unsupported address version");
  }
}
function encodeScriptAddress(input) {
  const { version, script } = parseSerializedScriptPublicKey(input.serializedScriptPublicKey);
  if (version !== input.scriptPublicKey.version || bytesToHex(script) !== input.scriptPublicKey.script.toLowerCase()) {
    throw new KaspaX402Error("invalid_kaspa_x402_binding", "serialized script public key does not match script public key");
  }
  if (version !== SCRIPT_PUBLIC_KEY_VERSION) {
    throw new KaspaX402Error("invalid_kaspa_x402_binding", "script public key version must be 0");
  }
  const payload = standardScriptAddressPayload(script);
  return encodeAddress(prefixForNetwork(input.network), ADDRESS_VERSION_SCRIPT_HASH, payload);
}
function addressForScriptPublicKey(serializedScriptPublicKey2, network) {
  const { version, script } = parseSerializedScriptPublicKey(serializedScriptPublicKey2);
  if (version !== SCRIPT_PUBLIC_KEY_VERSION) {
    throw new KaspaX402Error("invalid_kaspa_x402_binding", "script public key version must be 0");
  }
  const payload = standardScriptAddressPayload(script);
  const addressVersion = script.byteLength === 35 && script[0] === OP_DATA_33 ? ADDRESS_VERSION_PUB_KEY_ECDSA : script.byteLength === 35 && script[0] === OP_BLAKE2B ? ADDRESS_VERSION_SCRIPT_HASH : ADDRESS_VERSION_PUB_KEY;
  return encodeAddress(prefixForNetwork(network), addressVersion, payload);
}
function verifyKaspaSchnorrDigest(input) {
  try {
    const signature = hexToBytes(input.signature, { expectedLength: 64, errorCode: "invalid_kaspa_signature", label: "voucher.signature" });
    const digest = hexToBytes(input.digest, { expectedLength: 32, errorCode: "invalid_kaspa_x402_payload", label: "voucher.digest" });
    const publicKey = hexToBytes(input.publicKey, { expectedLength: 32, errorCode: "invalid_kaspa_public_key", label: "clientPublicKey" });
    return schnorr.verify(signature, digest, publicKey);
  } catch {
    return false;
  }
}
function decodeAddress(address) {
  const separator = address.indexOf(":");
  if (separator <= 0 || separator === address.length - 1) throw invalidAddress("address must contain prefix and payload");
  if (address !== address.toLowerCase()) throw invalidAddress("address must use lowercase encoding");
  const prefix = address.slice(0, separator);
  const payloadText = address.slice(separator + 1);
  if (!Object.values(PREFIX_BY_NETWORK).includes(prefix)) throw invalidAddress("unsupported address prefix");
  if (payloadText.length <= CHECKSUM_LENGTH) throw invalidAddress("address payload is too short");
  const encoded = Array.from(payloadText, (char) => {
    const value = CHARSET.indexOf(char);
    if (value < 0) throw invalidAddress("address contains an invalid character");
    return value;
  });
  const payload = encoded.slice(0, -CHECKSUM_LENGTH);
  const checksum = encoded.slice(-CHECKSUM_LENGTH);
  if (computeChecksum(prefix, payload) !== fiveBitToU64(checksum)) throw invalidAddress("address checksum is invalid");
  const decoded = conv5to8(payload);
  if (decoded.byteLength < 1) throw invalidAddress("address payload is empty");
  const version = decoded[0];
  return { prefix, version, payload: decoded.slice(1) };
}
function encodeAddress(prefix, version, payload) {
  const payload5 = conv8to5(Uint8Array.of(version, ...payload));
  const checksum5 = conv8to5(u64Bytes(computeChecksum(prefix, payload5)).slice(3));
  return `${prefix}:${[...payload5, ...checksum5].map((value) => CHARSET[value]).join("")}`;
}
function standardScriptAddressPayload(script) {
  if (script.byteLength === 34 && script[0] === OP_DATA_32 && script[33] === OP_CHECK_SIG) return script.slice(1, 33);
  if (script.byteLength === 35 && script[0] === OP_DATA_33 && script[34] === OP_CHECK_SIG_ECDSA) return script.slice(1, 34);
  if (script.byteLength === 35 && script[0] === OP_BLAKE2B && script[1] === OP_DATA_32 && script[34] === OP_EQUAL) return script.slice(2, 34);
  throw new KaspaX402Error("invalid_kaspa_x402_binding", "script public key is not a standard address script");
}
function parseSerializedScriptPublicKey(serialized) {
  const bytes = hexToBytes(serialized, { errorCode: "invalid_kaspa_x402_binding", label: "serializedScriptPublicKey" });
  if (bytes.byteLength < 2) throw new KaspaX402Error("invalid_kaspa_x402_binding", "serialized script public key is too short");
  return {
    version: bytes[0] << 8 | bytes[1],
    script: bytes.slice(2)
  };
}
function serializeScriptPublicKey(script) {
  return bytesToHex(Uint8Array.of(SCRIPT_PUBLIC_KEY_VERSION >>> 8 & 255, SCRIPT_PUBLIC_KEY_VERSION & 255, ...script));
}
function prefixForNetwork(network) {
  const prefix = PREFIX_BY_NETWORK[network];
  if (!prefix) throw new KaspaX402Error("invalid_kaspa_x402_network", "unsupported Kaspa network");
  return prefix;
}
function computeChecksum(prefix, payload) {
  const prefix5 = Array.from(prefix, (char) => char.charCodeAt(0) & 31);
  return polymod([...prefix5, 0, ...payload, 0, 0, 0, 0, 0, 0, 0, 0]);
}
function polymod(values) {
  let c = 1n;
  for (const d of values) {
    const c0 = c >> 35n;
    c = (c & 0x07ffffffffn) << 5n ^ BigInt(d);
    if ((c0 & 0x01n) !== 0n) c ^= 0x98f2bc8e61n;
    if ((c0 & 0x02n) !== 0n) c ^= 0x79b76d99e2n;
    if ((c0 & 0x04n) !== 0n) c ^= 0xf33e5fb3c4n;
    if ((c0 & 0x08n) !== 0n) c ^= 0xae2eabe2a8n;
    if ((c0 & 0x10n) !== 0n) c ^= 0x1e4f43e470n;
  }
  return c ^ 1n;
}
function conv8to5(payload) {
  const outputLength = Math.floor(payload.byteLength * 8 / 5) + (payload.byteLength % 5 === 0 ? 0 : 1);
  const output = new Array(outputLength);
  let outputIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (const byte of payload) {
    buffer = buffer << 8 | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output[outputIndex++] = buffer >> bits & 31;
      buffer &= (1 << bits) - 1;
    }
  }
  if (bits > 0) output[outputIndex] = buffer << 5 - bits & 31;
  return output;
}
function conv5to8(payload) {
  const output = new Uint8Array(Math.floor(payload.length * 5 / 8));
  let outputIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (const value of payload) {
    if (value < 0 || value > 31) throw invalidAddress("five-bit payload value is outside range");
    buffer = buffer << 5 | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      output[outputIndex++] = buffer >> bits & 255;
      buffer &= (1 << bits) - 1;
    }
  }
  return output;
}
function fiveBitToU64(values) {
  return bigintFromBytes(conv5to8(values));
}
function u64Bytes(value) {
  const bytes = new Uint8Array(8);
  for (let offset = 7, remaining = value; offset >= 0; offset -= 1, remaining >>= 8n) {
    bytes[offset] = Number(remaining & 0xffn);
  }
  return bytes;
}
function bigintFromBytes(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value << 8n | BigInt(byte);
  return value;
}
function invalidAddress(message) {
  return new KaspaX402Error("invalid_kaspa_x402_payload", message);
}

// protocol/packages/adapters/src/trusted-node-url.ts
function trustedNodeUrl(input, kind, allowInsecureLoopback = false) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Kaspa ${kind} endpoint is not a URL`);
  }
  const secure = kind === "rest" ? "https:" : "wss:";
  const insecure = kind === "rest" ? "http:" : "ws:";
  const hostname = url.hostname.toLowerCase();
  const literalLoopback = hostname === "127.0.0.1" || hostname === "[::1]";
  if (url.protocol !== secure && !(url.protocol === insecure && allowInsecureLoopback && literalLoopback))
    throw new Error(`Kaspa ${kind} endpoint must use ${secure} except explicit literal-loopback development`);
  if (url.username || url.password || url.hash)
    throw new Error(`Kaspa ${kind} endpoint must not contain credentials or fragments`);
  return url;
}

// protocol/packages/adapters/src/adapters.ts
var NATIVE_SUBNETWORK_ID = "00".repeat(20);
var MAX_SAFE_TRANSACTION_ARTIFACT_CHARS = 128 * 1024;
var MAX_SAFE_TRANSACTION_INPUTS = 16;
var MAX_SAFE_TRANSACTION_OUTPUTS = 64;
var MAX_SAFE_TRANSACTION_FEE_SOMPI = 100000000n;
var MAX_KASPA_REST_RESPONSE_BYTES = 512 * 1024;
var MAX_PNN_SELECTED_CHAIN_BYTES = 4 * 1024 * 1024;
var MAX_PNN_MESSAGE_BYTES = MAX_PNN_SELECTED_CHAIN_BYTES + 64 * 1024;
var MAX_KASPA_REST_UTXOS_PER_ADDRESS = 512;
var U64_MAX = 0xffffffffffffffffn;
var ScriptAddressBook = class {
  #scriptToAddress = /* @__PURE__ */ new Map();
  #outpointToAddress = /* @__PURE__ */ new Map();
  #network;
  constructor(network) {
    if (network !== void 0) this.bindNetwork(network);
  }
  get network() {
    return this.#network;
  }
  bindNetwork(network) {
    parseKaspaNetwork(network);
    if (this.#network !== void 0 && this.#network !== network) throw new Error("address book network mismatch");
    this.#network = network;
  }
  record(scriptPublicKey, address) {
    const network = address.startsWith("kaspa:") ? "kaspa:mainnet" : address.startsWith("kaspatest:") ? "kaspa:testnet-10" : void 0;
    if (network === void 0 && this.#network === "kaspa:mainnet") throw new Error("mainnet address book requires a network-prefixed address");
    this.bindNetwork(network ?? "kaspa:testnet-10");
    this.#scriptToAddress.set(scriptPublicKey.toLowerCase(), address);
  }
  recordOutpoint(outpoint, scriptPublicKey, address) {
    this.record(scriptPublicKey, address);
    this.#outpointToAddress.set(outpointKey(outpoint), address);
  }
  addresses() {
    return Array.from(new Set(this.#scriptToAddress.values()));
  }
  addressForScriptPublicKey(scriptPublicKey) {
    return this.#scriptToAddress.get(scriptPublicKey.toLowerCase());
  }
  addressForOutpoint(outpoint) {
    return this.#outpointToAddress.get(outpointKey(outpoint));
  }
};
var NativeAddressCodec = class {
  #book;
  #allowMainnet;
  constructor(book, options = {}) {
    this.#book = book;
    this.#allowMainnet = options.allowMainnet === true;
  }
  scriptPublicKeyForAddress(address, network) {
    assertMainnetAllowed(parseKaspaNetwork(network), this.#allowMainnet, "NativeAddressCodec");
    const serialized = scriptPublicKeyForAddress(address, network);
    this.#book.record(serialized, address);
    return serialized;
  }
  encodeScriptAddress(input) {
    assertMainnetAllowed(parseKaspaNetwork(input.network), this.#allowMainnet, "NativeAddressCodec");
    const address = encodeScriptAddress(input);
    this.#book.record(input.serializedScriptPublicKey, address);
    return address;
  }
};
var VerifiedKaspaChainProvider = class {
  #client;
  #book;
  #claimFeeSompi;
  #network;
  get network() {
    return this.#network;
  }
  constructor(client, book, claimFeeSompi, options = {}) {
    this.#client = client;
    this.#book = book;
    this.#claimFeeSompi = claimFeeSompi;
    this.#network = boundNetwork(client, options, "VerifiedKaspaChainProvider");
    book.bindNetwork(this.#network);
  }
  async getUtxo(outpoint, network) {
    assertBoundNetwork(network, this.#network);
    let address = this.#book.addressForOutpoint(outpoint);
    if (!address) {
      const transaction2 = await this.#client.getTransaction(outpoint.txid);
      const output2 = transactionOutputAt(transaction2, outpoint);
      if (!output2) return null;
      address = this.#book.addressForScriptPublicKey(
        normalizeRestScript(requiredRestScript(output2))
      );
    }
    if (!address) {
      throw invalidTransaction(
        "current covenant output script has no derived address"
      );
    }
    const observed = await this.#client.observeAcceptedUtxo(address, outpoint);
    if (!observed) return null;
    const { transaction, output, utxo: match, evidence: acceptance } = observed;
    if (!transaction || !output) {
      throw invalidTransaction(
        "current covenant outpoint lacks accepted transaction evidence"
      );
    }
    if (String(output.amount) !== match.amount || normalizeRestScript(requiredRestScript(output)).toLowerCase() !== match.scriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "current covenant outpoint conflicts with its transaction output"
      );
    }
    this.#book.recordOutpoint(outpoint, match.scriptPublicKey, address);
    const covenantId = restOutputCovenant(output)?.covenantId;
    return {
      ...match,
      ...covenantId ? { covenantId } : {},
      acceptance,
      finality: "accepted"
    };
  }
  async verifyCovenantGenesis(request) {
    const covenantId = request.utxo.covenantId;
    if (!isNonzeroHash32(covenantId)) return null;
    const transaction = await this.#client.getTransaction(
      request.utxo.outpoint.txid
    );
    if (!transaction?.is_accepted || transaction.version !== 1 || transaction.transaction_id?.toLowerCase() !== request.utxo.outpoint.txid.toLowerCase() || !Array.isArray(transaction.inputs) || !Array.isArray(transaction.outputs) || transaction.outputs.length !== 1) {
      return null;
    }
    const genesisOutput = transactionOutputAt(
      transaction,
      request.utxo.outpoint
    );
    const binding = genesisOutput ? restOutputCovenant(genesisOutput) : void 0;
    if (!genesisOutput || !binding || binding.covenantId !== covenantId || String(genesisOutput.amount) !== request.utxo.amount || normalizeRestScript(requiredRestScript(genesisOutput)) !== request.utxo.scriptPublicKey.toLowerCase()) {
      return null;
    }
    const authorizingInput = transaction.inputs[binding.authorizingInput];
    if (!authorizingInput || restInputCovenantId(authorizingInput) !== void 0) {
      return null;
    }
    const authorizingOutpoint = restInputOutpoint(authorizingInput);
    if (!authorizingOutpoint) return null;
    const authorizedOutputs = transaction.outputs.map((output, position) => ({
      index: restOutputIndex(output, position),
      output,
      binding: restOutputCovenant(output)
    })).filter(
      (item) => item.binding?.covenantId === covenantId && item.binding.authorizingInput === binding.authorizingInput
    ).sort((left, right) => left.index - right.index);
    if (authorizedOutputs.length !== 1 || authorizedOutputs[0]?.index !== request.utxo.outpoint.index) {
      return null;
    }
    const computed = transactionV1CovenantId(
      authorizingOutpoint,
      authorizedOutputs.map(({ index, output }) => ({
        index,
        output: {
          amount: String(output.amount),
          scriptPublicKey: normalizeRestScript(requiredRestScript(output)),
          covenant: null
        }
      }))
    );
    if (computed !== covenantId) return null;
    void request.payment;
    return {
      covenantId,
      authorizingInput: authorizingOutpoint,
      genesisOutpoint: structuredClone(request.utxo.outpoint),
      genesisScriptPublicKey: request.utxo.scriptPublicKey.toLowerCase(),
      genesisAmount: request.utxo.amount,
      totalOutputCount: transaction.outputs.length,
      authorizedOutputCount: authorizedOutputs.length,
      acceptance: request.utxo.acceptance
    };
  }
  async verifyTopUp(request) {
    const covenantId = request.utxo.covenantId;
    if (!isNonzeroHash32(covenantId) || covenantId !== request.previous.covenantId.toLowerCase() || covenantId !== request.next.covenantId.toLowerCase()) {
      return null;
    }
    const transaction = await this.#client.getTransaction(
      request.next.activeOutpoint.txid
    );
    if (!transaction?.is_accepted || transaction.version !== 1 || transaction.transaction_id?.toLowerCase() !== request.next.activeOutpoint.txid.toLowerCase() || !Array.isArray(transaction.inputs) || !Array.isArray(transaction.outputs)) {
      return null;
    }
    const covenantInputs = transaction.inputs.map((input, index) => ({
      index,
      input,
      covenantId: restInputCovenantId(input)
    })).filter((item) => item.covenantId === covenantId);
    if (covenantInputs.length !== 1) return null;
    const covenantInput = covenantInputs[0];
    const spentOutpoint = restInputOutpoint(covenantInput.input);
    if (!spentOutpoint || !sameOutpoint2(spentOutpoint, request.previous.activeOutpoint)) {
      return null;
    }
    const successors = transaction.outputs.map((output, position) => ({
      index: restOutputIndex(output, position),
      output,
      binding: restOutputCovenant(output)
    })).filter((item) => item.binding?.covenantId === covenantId);
    if (successors.length !== 1) return null;
    const successor = successors[0];
    if (successor.binding?.authorizingInput !== covenantInput.index || successor.index !== request.next.activeOutpoint.index || String(successor.output.amount) !== request.next.fundingAmount || normalizeRestScript(requiredRestScript(successor.output)) !== request.next.activeScriptPublicKey.toLowerCase()) {
      return null;
    }
    void request.payment;
    return {
      covenantId,
      spentOutpoint,
      successorOutpoint: structuredClone(request.next.activeOutpoint),
      successorScriptPublicKey: request.next.activeScriptPublicKey.toLowerCase(),
      successorAmount: request.next.fundingAmount,
      authorizedSuccessorCount: successors.length,
      authorizingInput: covenantInput.index,
      acceptance: request.utxo.acceptance
    };
  }
  async discoverCovenantLineage(_request) {
    throw invalidTransaction(
      "authoritative covenant lineage discovery requires Kaspa PNN GetVirtualChainFromBlockV2"
    );
  }
  async getVirtualDaaScore() {
    return this.#client.getVirtualDaaScore();
  }
  async estimateClaimFee() {
    return this.#claimFeeSompi;
  }
  async sendTransaction(transaction) {
    const parsed = parseSafeTransactionArtifact(transaction);
    const accepted = await this.#client.getTransaction(parsed.id);
    if (accepted?.is_accepted) {
      assertChainTransactionMatchesSafe(accepted, parsed);
      return {
        transactionId: parsed.id,
        finality: "accepted",
        evidence: await this.#client.acceptedTransactionEvidence(parsed.id)
      };
    }
    let transactionId;
    try {
      transactionId = await this.#client.submitTransaction(transaction);
    } catch (error) {
      if (!isDuplicateTransactionError(error)) throw error;
      transactionId = parsed.id;
    }
    if (transactionId.toLowerCase() !== parsed.id) {
      throw new KaspaX402Error2(
        "invalid_kaspa_transaction",
        "Kaspa REST returned a transaction id that does not match the exact artifact"
      );
    }
    const acceptedTransaction = await this.#client.waitForTransactionAccepted(
      parsed
    );
    return {
      transactionId: parsed.id,
      finality: "accepted",
      evidence: await this.#client.acceptedTransactionEvidence(
        acceptedTransaction.transaction_id ?? parsed.id
      )
    };
  }
};
var VerifiedExactSettlementReconciler = class {
  #client;
  #network;
  constructor(client, options = {}) {
    this.#client = client;
    this.#network = boundNetwork(client, options, "VerifiedExactSettlementReconciler");
  }
  async reconcileExactSettlement(attempt) {
    assertBoundNetwork(attempt.network ?? "kaspa:testnet-10", this.#network);
    const transaction = await this.#client.getTransaction(
      attempt.transactionId
    );
    if (!transaction?.is_accepted) {
      return {
        status: "unknown",
        transactionId: attempt.transactionId,
        reason: "exact transaction is not yet accepted by the trusted REST source"
      };
    }
    const artifact = parseSafeTransactionArtifact(attempt.transaction);
    assertChainTransactionMatchesSafe(transaction, artifact);
    const artifactOutput = artifact.outputs[attempt.paymentOutputIndex];
    const chainOutput = transactionOutputAt(transaction, {
      txid: attempt.transactionId,
      index: attempt.paymentOutputIndex
    });
    if (!artifactOutput || !chainOutput) {
      throw invalidTransaction(
        "accepted exact transaction is missing the persisted payment output"
      );
    }
    const chainScript = normalizeRestScript(requiredRestScript(chainOutput));
    if (artifactOutput.scriptPublicKey.toLowerCase() !== attempt.payToScriptPublicKey.toLowerCase() || chainScript !== attempt.payToScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "accepted exact transaction payment script does not match the persisted attempt"
      );
    }
    if (!attempt.head) {
      if (artifactOutput.value !== attempt.amount) {
        throw invalidTransaction(
          "accepted exact transaction payment amount does not match the persisted attempt"
        );
      }
      return {
        status: "accepted",
        transactionId: attempt.transactionId,
        finality: "accepted",
        paymentOutput: {
          amount: attempt.amount,
          scriptPublicKey: attempt.payToScriptPublicKey
        }
      };
    }
    const successor = attempt.head.successor;
    if (successor.outpoint.txid.toLowerCase() !== attempt.transactionId.toLowerCase() || successor.outpoint.index !== attempt.paymentOutputIndex || successor.amount !== artifactOutput.value || successor.scriptPublicKey.toLowerCase() !== artifactOutput.scriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "accepted exact transaction successor does not match the persisted attempt"
      );
    }
    return {
      status: "accepted",
      transactionId: attempt.transactionId,
      finality: "accepted",
      // For additive exact the charged payment is the delta, while the chain
      // output is the cumulative successor amount validated immediately above.
      paymentOutput: {
        amount: attempt.amount,
        scriptPublicKey: attempt.payToScriptPublicKey
      },
      continuation: structuredClone(successor)
    };
  }
};
var VerifiedExactTransactionVerifier = class {
  #client;
  #maxFeeSompi;
  #network;
  constructor(client, options = {}) {
    this.#client = client;
    this.#network = boundNetwork(client, options, "VerifiedExactTransactionVerifier");
    this.#maxFeeSompi = BigInt(
      options.maxFeeSompi ?? MAX_SAFE_TRANSACTION_FEE_SOMPI
    );
    if (this.#maxFeeSompi < 0n || this.#maxFeeSompi > U64_MAX) {
      throw new Error("maxFeeSompi must fit in uint64");
    }
  }
  async verifyExactPayment(request) {
    assertBoundNetwork(request.network, this.#network);
    if (request.transactionEncoding !== KIP10_EXACT_TRANSACTION_ENCODING) {
      throw invalidTransaction("unsupported exact transaction encoding");
    }
    if (request.profile === "standard-native") {
      return this.#verifyStandardNative(request);
    }
    if (!request.head)
      throw invalidTransaction(
        "additive exact verification requires head challenge terms"
      );
    return this.#verifyAdditiveHead(request);
  }
  async #verifyAdditiveHead(request) {
    const head = request.head;
    if (request.paymentOutputIndex !== 0 || head.paymentOutputIndex !== 0) {
      throw invalidTransaction(
        "additive exact successor must remain at output index 0"
      );
    }
    if (request.payToScriptPublicKey.toLowerCase() !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact payTo script must identify the head script"
      );
    }
    const template = parseKip10AdditiveRedeemScript(head.headRedeemScript);
    if (template.amount !== head.additiveThresholdSompi || BigInt(head.additiveThresholdSompi) <= 0n) {
      throw invalidTransaction(
        "additive exact KIP-10 threshold does not match the positive head threshold"
      );
    }
    if (BigInt(request.amount) < BigInt(head.additiveThresholdSompi)) {
      throw invalidTransaction(
        "additive exact payment is below the head threshold"
      );
    }
    const expectedHeadScript = serializedScriptPublicKey(
      payToScriptHashScript(head.headRedeemScript)
    ).toLowerCase();
    if (expectedHeadScript !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact redeem script does not derive the advertised head script"
      );
    }
    const transaction = parseSafeTransactionArtifact(request.transaction);
    assertAdditiveTransactionEnvelope(transaction, this.#maxFeeSompi);
    const reference = exactV1ReferenceTransaction(transaction);
    const transactionId = transactionV1Id(reference);
    if (transaction.id !== transactionId)
      throw invalidTransaction(
        "additive exact transaction id does not match canonical fields"
      );
    const headInput = transaction.inputs[0];
    if (!sameOutpoint2(
      { txid: headInput.transactionId, index: headInput.index },
      head.expectedHeadOutpoint
    )) {
      throw invalidTransaction(
        "additive exact transaction does not spend the expected head outpoint at input 0"
      );
    }
    if (headInput.utxo.amount !== head.headAmount || headInput.utxo.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact embedded head evidence does not match challenge terms"
      );
    }
    if (headInput.signatureScript !== buildKip10AdditiveBorrowSignatureScript(head.headRedeemScript)) {
      throw invalidTransaction(
        "additive exact head input does not select the canonical KIP-10 borrower branch"
      );
    }
    const successor = transaction.outputs[0];
    if (successor.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact successor script does not match the head"
      );
    }
    if (BigInt(successor.value) !== BigInt(head.headAmount) + BigInt(request.amount)) {
      throw invalidTransaction(
        "additive exact successor delta must equal the advertised amount"
      );
    }
    const fundingEvidence = /* @__PURE__ */ new Map();
    for (let index = 1; index < transaction.inputs.length; index += 1) {
      const evidence = transactionV1SchnorrSignatureEvidence(reference, index);
      if (!verifyKaspaSchnorrDigest(evidence))
        throw invalidTransaction("additive exact payer signature is invalid");
      fundingEvidence.set(index, evidence);
    }
    const accepted = await this.#client.getTransaction(transaction.id);
    const finality = accepted?.is_accepted ? "accepted" : void 0;
    if (accepted?.is_accepted)
      assertChainTransactionMatchesSafe(accepted, transaction);
    if (!finality && Date.parse(head.expiresAt) <= Date.now())
      throw invalidTransaction("additive exact challenge has expired");
    const readCache = trustedInputReadCache();
    const trustedHead = await this.#trustedInput(
      headInput,
      request.network,
      finality === "accepted",
      readCache
    );
    if (trustedHead.amount !== head.headAmount || trustedHead.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact head challenge does not match trusted chain state"
      );
    }
    const payerScripts = /* @__PURE__ */ new Set();
    for (let index = 1; index < transaction.inputs.length; index += 1) {
      const input = transaction.inputs[index];
      const trusted = await this.#trustedInput(
        input,
        request.network,
        finality === "accepted",
        readCache
      );
      if (trusted.amount !== input.utxo.amount || trusted.scriptPublicKey !== input.utxo.scriptPublicKey) {
        throw invalidTransaction(
          "additive exact embedded payer UTXO evidence does not match trusted chain state"
        );
      }
      payerScripts.add(trusted.scriptPublicKey);
    }
    if (request.authorization.inputIndex < 1 || request.authorization.inputIndex >= transaction.inputs.length) {
      throw invalidTransaction(
        "additive exact request authorization must select a payer input"
      );
    }
    const authorizationEvidence = fundingEvidence.get(
      request.authorization.inputIndex
    );
    if (!authorizationEvidence)
      throw invalidTransaction(
        "additive exact request authorization input is not signed"
      );
    const requestAuthorization = verifyExactRequestAuthorization(
      request,
      transactionId,
      authorizationEvidence.publicKey
    );
    const change = transaction.outputs[1];
    if (change && !payerScripts.has(change.scriptPublicKey)) {
      throw invalidTransaction(
        "additive exact change output is not controlled by a verified payer input"
      );
    }
    return {
      transactionId,
      paymentOutput: {
        amount: request.amount,
        scriptPublicKey: successor.scriptPublicKey,
        address: request.payTo
      },
      continuation: {
        outpoint: { txid: transactionId, index: 0 },
        amount: successor.value,
        scriptPublicKey: successor.scriptPublicKey
      },
      requestAuthorization,
      ...finality ? { finality } : {}
    };
  }
  async #verifyStandardNative(request) {
    const transaction = parseSafeTransactionArtifact(request.transaction);
    assertStandardNativeTransactionEnvelope(transaction, this.#maxFeeSompi);
    const reference = exactV0ReferenceTransaction(transaction);
    const transactionId = exactV0TransactionId(reference);
    if (transaction.id !== transactionId)
      throw invalidTransaction(
        "standard-native transaction id does not match canonical fields"
      );
    const merchantOutputs = transaction.outputs.map((output, index) => ({ output, index })).filter(
      ({ output }) => output.scriptPublicKey === request.payToScriptPublicKey.toLowerCase()
    );
    if (merchantOutputs.length !== 1)
      throw invalidTransaction(
        "standard-native transaction must contain exactly one merchant output"
      );
    const merchant = merchantOutputs[0];
    if (merchant.index !== request.paymentOutputIndex)
      throw invalidTransaction(
        "standard-native payment output index is not canonical"
      );
    if (merchant.output.value !== request.amount)
      throw invalidTransaction(
        "standard-native merchant output must equal the accepted amount"
      );
    const fundingEvidence = transaction.inputs.map((_, index) => {
      const evidence = exactV0SchnorrSignatureEvidence(reference, index);
      if (!verifyKaspaSchnorrDigest(evidence))
        throw invalidTransaction(
          "standard-native funding signature is invalid"
        );
      return evidence;
    });
    const accepted = await this.#client.getTransaction(transaction.id);
    const finality = accepted?.is_accepted ? "accepted" : void 0;
    if (accepted?.is_accepted)
      assertChainTransactionMatchesSafe(accepted, transaction);
    const payerScripts = /* @__PURE__ */ new Set();
    const readCache = trustedInputReadCache();
    for (let index = 0; index < transaction.inputs.length; index += 1) {
      const input = transaction.inputs[index];
      const previous = await this.#trustedInput(
        input,
        request.network,
        finality === "accepted",
        readCache
      );
      if (previous.amount !== input.utxo.amount || previous.scriptPublicKey !== input.utxo.scriptPublicKey) {
        throw invalidTransaction(
          "standard-native embedded UTXO evidence does not match trusted chain state"
        );
      }
      payerScripts.add(previous.scriptPublicKey);
    }
    if (request.authorization.inputIndex < 0 || request.authorization.inputIndex >= transaction.inputs.length) {
      throw invalidTransaction(
        "standard-native request authorization input is outside the transaction"
      );
    }
    const authorizationEvidence = fundingEvidence[request.authorization.inputIndex];
    if (!authorizationEvidence)
      throw invalidTransaction(
        "standard-native request authorization input is not signed"
      );
    const requestAuthorization = verifyExactRequestAuthorization(
      request,
      transactionId,
      authorizationEvidence.publicKey
    );
    const changeOutputs = transaction.outputs.filter(
      (_, index) => index !== merchant.index
    );
    if (changeOutputs.length > 1)
      throw invalidTransaction(
        "standard-native transaction may contain at most one payer change output"
      );
    if (changeOutputs[0] && !payerScripts.has(changeOutputs[0].scriptPublicKey)) {
      throw invalidTransaction(
        "standard-native change output is not controlled by a verified payer input"
      );
    }
    return {
      transactionId,
      paymentOutput: {
        amount: merchant.output.value,
        scriptPublicKey: merchant.output.scriptPublicKey,
        address: request.payTo
      },
      requestAuthorization,
      ...finality ? { finality } : {}
    };
  }
  async #trustedInput(input, network, acceptedCandidateSpendsInput, cache) {
    const transactionKey = input.transactionId.toLowerCase();
    let previousRead = cache.transactions.get(transactionKey);
    if (!previousRead) {
      previousRead = this.#client.getTransaction(transactionKey);
      cache.transactions.set(transactionKey, previousRead);
    }
    const previous = await previousRead;
    if (!previous?.is_accepted || !Array.isArray(previous.outputs)) {
      throw invalidTransaction(
        "standard-native input origin is not accepted chain state"
      );
    }
    const output = previous.outputs.find((candidate) => candidate.index === input.index) ?? previous.outputs[input.index];
    if (!output || output.amount === void 0 || typeof output.script_public_key !== "string") {
      throw invalidTransaction(
        "standard-native input origin output is missing"
      );
    }
    const trusted = {
      amount: String(output.amount),
      scriptPublicKey: normalizeRestScript(output.script_public_key)
    };
    if (acceptedCandidateSpendsInput) return trusted;
    const address = addressForScriptPublicKey(trusted.scriptPublicKey, network);
    let utxoRead = cache.utxosByAddress.get(address);
    if (!utxoRead) {
      utxoRead = this.#client.getUtxosForAddress(address);
      cache.utxosByAddress.set(address, utxoRead);
    }
    const unspent = (await utxoRead).some(
      (utxo) => sameOutpoint2(utxo.outpoint, {
        txid: input.transactionId,
        index: input.index
      }) && utxo.amount === trusted.amount && utxo.scriptPublicKey === trusted.scriptPublicKey
    );
    if (!unspent)
      throw invalidTransaction(
        "standard-native input is not currently unspent"
      );
    return trusted;
  }
};
function verifyExactRequestAuthorization(request, transactionId, publicKey) {
  const authorization = request.authorization;
  if (authorization.version !== "kaspa-x402-exact-request-authorization-v2" || !Number.isInteger(authorization.inputIndex) || authorization.inputIndex < 0 || !/^[0-9a-fA-F]{128}$/.test(authorization.signature)) {
    throw invalidTransaction("exact request authorization is malformed");
  }
  const expiresAt = Date.parse(authorization.expiresAt);
  if (!Number.isFinite(expiresAt))
    throw invalidTransaction("exact request authorization expiry is invalid");
  if (expiresAt <= Date.now())
    throw invalidTransaction("exact request authorization has expired");
  const digest = exactRequestAuthorizationDigest({
    network: request.network,
    profile: request.profile,
    transactionId,
    paymentOutputIndex: request.paymentOutputIndex,
    amount: request.amount,
    payTo: request.payTo,
    payToScriptPublicKey: request.payToScriptPublicKey,
    paymentRequirementsHash: request.paymentRequirementsHash,
    requestHash: request.requestHash,
    paymentIdentifier: request.paymentIdentifier,
    challengeId: request.head?.challengeId,
    inputIndex: authorization.inputIndex,
    expiresAt: authorization.expiresAt
  });
  if (authorization.digest.toLowerCase() !== digest || !verifyKaspaSchnorrDigest({
    digest,
    signature: authorization.signature,
    publicKey
  })) {
    throw invalidTransaction(
      "exact request authorization signature is invalid"
    );
  }
  return {
    authorizationId: exactRequestAuthorizationId(authorization),
    digest,
    inputIndex: authorization.inputIndex,
    publicKey
  };
}
function trustedInputReadCache() {
  return {
    transactions: /* @__PURE__ */ new Map(),
    utxosByAddress: /* @__PURE__ */ new Map()
  };
}
var KaspaRestClient = class {
  /** Legacy REST authority is Testnet-10 only. Mainnet uses selected PNN authorities. */
  get network() {
    return "kaspa:testnet-10";
  }
  #baseUrl;
  #fetch;
  #timeoutMs;
  #acceptanceTimeoutMs;
  #acceptancePollMs;
  #maxResponseBytes;
  #maxUtxosPerAddress;
  constructor(baseUrl, options = {}) {
    const approved = trustedNodeUrl(baseUrl, "rest", options.allowInsecureLoopback);
    if (approved.search) throw new Error("Kaspa REST base URL must not contain a query");
    this.#baseUrl = approved.href.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 8e3;
    this.#acceptanceTimeoutMs = options.acceptanceTimeoutMs ?? 6e4;
    this.#acceptancePollMs = options.acceptancePollMs ?? 1e3;
    this.#maxResponseBytes = options.maxResponseBytes ?? MAX_KASPA_REST_RESPONSE_BYTES;
    this.#maxUtxosPerAddress = options.maxUtxosPerAddress ?? MAX_KASPA_REST_UTXOS_PER_ADDRESS;
    if (!Number.isSafeInteger(this.#maxResponseBytes) || this.#maxResponseBytes <= 0)
      throw new Error("maxResponseBytes must be a positive safe integer");
    if (!Number.isSafeInteger(this.#maxUtxosPerAddress) || this.#maxUtxosPerAddress <= 0)
      throw new Error("maxUtxosPerAddress must be a positive safe integer");
  }
  async health() {
    const blockdag = await this.#json("/info/blockdag");
    if (blockdag.networkName !== "kaspa-testnet-10") {
      throw new KaspaX402Error2(
        "invalid_kaspa_x402_network",
        `unexpected Kaspa REST network ${blockdag.networkName}`
      );
    }
    return {
      ok: true,
      networkName: blockdag.networkName,
      virtualDaaScore: String(blockdag.virtualDaaScore)
    };
  }
  async getVirtualDaaScore() {
    return (await this.health()).virtualDaaScore;
  }
  async getUtxosForAddress(address) {
    const utxos = await this.#json(
      `/addresses/${encodeURIComponent(address)}/utxos`,
      { headers: { "cache-control": "no-cache" } }
    );
    if (!Array.isArray(utxos))
      throw invalidTransaction("Kaspa REST UTXO response must be an array");
    if (utxos.length > this.#maxUtxosPerAddress)
      throw invalidTransaction(
        `Kaspa REST UTXO response exceeds ${this.#maxUtxosPerAddress} entries`
      );
    return utxos.map((utxo) => ({
      outpoint: {
        txid: String(utxo.outpoint.transactionId).toLowerCase(),
        index: Number(utxo.outpoint.index)
      },
      amount: String(utxo.utxoEntry.amount),
      scriptPublicKey: normalizeRestScript(
        utxo.utxoEntry.scriptPublicKey.scriptPublicKey
      ),
      finality: "accepted",
      ...optionalCovenantId(
        utxo.utxoEntry.covenantId ?? utxo.utxoEntry.covenant_id
      )
    }));
  }
  async submitTransaction(transaction) {
    const parsed = parseSafeTransactionArtifact(transaction);
    const result = await this.#json(
      "/transactions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({
          transaction: restSubmitTransactionFromSafe(parsed),
          allowOrphan: false
        })
      }
    );
    if (typeof result.error === "string" && result.error)
      throw invalidTransaction(
        `Kaspa REST rejected transaction: ${result.error}`
      );
    if (typeof result.transactionId !== "string" || !/^[0-9a-fA-F]{64}$/.test(result.transactionId)) {
      throw invalidTransaction("Kaspa REST did not return a transaction id");
    }
    return result.transactionId.toLowerCase();
  }
  async getTransaction(transactionId) {
    try {
      return await this.#json(
        `/transactions/${encodeURIComponent(transactionId.toLowerCase())}?inputs=true&outputs=true&resolve_previous_outpoints=no`,
        { headers: { "cache-control": "no-cache" } }
      );
    } catch (error) {
      if (error instanceof RestNotFoundError) return null;
      throw error;
    }
  }
  async waitForTransactionAccepted(transaction) {
    const deadline = Date.now() + this.#acceptanceTimeoutMs;
    let last = "not checked";
    while (Date.now() <= deadline) {
      const accepted = await this.getTransaction(transaction.id);
      if (accepted?.is_accepted) {
        assertChainTransactionMatchesSafe(accepted, transaction);
        return accepted;
      }
      const acceptance = await this.#transactionAccepted(transaction.id);
      if (acceptance)
        last = "acceptance endpoint returned true before transaction details were indexed";
      else last = "transaction not accepted yet";
      await sleep(this.#acceptancePollMs);
    }
    throw invalidTransaction(
      `exact transaction did not reach accepted finality: ${last}`
    );
  }
  async observeAcceptedUtxo(address, outpoint) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await this.#chainCheckpoint();
      let observation = null;
      let observationError;
      try {
        const [utxos, transaction] = await Promise.all([
          this.getUtxosForAddress(address),
          this.getTransaction(outpoint.txid)
        ]);
        const utxo = utxos.find(
          (candidate) => sameOutpoint2(candidate.outpoint, outpoint)
        );
        if (utxo && transaction) {
          const output = transactionOutputAt(transaction, outpoint);
          if (!output) {
            throw invalidTransaction(
              "current covenant outpoint lacks accepted transaction output"
            );
          }
          observation = {
            utxo,
            transaction,
            output,
            evidence: await this.#acceptedEvidenceAtCheckpoint(
              transaction,
              before
            )
          };
        }
      } catch (error) {
        observationError = error;
      }
      const after = await this.#chainCheckpoint();
      if (sameChainCheckpoint(before, after)) {
        if (observationError) throw observationError;
        return observation;
      }
    }
    throw invalidTransaction(
      "Kaspa REST UTXO checkpoint changed during every bounded read"
    );
  }
  async acceptedTransactionEvidence(transactionId) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await this.#chainCheckpoint();
      let evidence;
      let observationError;
      try {
        const transaction = await this.getTransaction(transactionId);
        if (!transaction) {
          throw invalidTransaction("Kaspa REST transaction is unavailable");
        }
        evidence = await this.#acceptedEvidenceAtCheckpoint(
          transaction,
          before
        );
      } catch (error) {
        observationError = error;
      }
      const after = await this.#chainCheckpoint();
      if (sameChainCheckpoint(before, after)) {
        if (observationError) throw observationError;
        return evidence;
      }
    }
    throw invalidTransaction(
      "Kaspa REST transaction checkpoint changed during every bounded read"
    );
  }
  async #acceptedEvidenceAtCheckpoint(transaction, checkpoint) {
    const acceptingBlockHash = hashValue(
      transaction.accepting_block_hash,
      "Kaspa REST accepting block hash"
    );
    const block = await this.#json(
      `/blocks/${acceptingBlockHash}?includeTransactions=false`,
      { headers: { "cache-control": "no-cache" } }
    );
    const reportedHash = hashValue(
      block.verboseData?.hash,
      "Kaspa REST accepting block response hash"
    );
    if (reportedHash !== acceptingBlockHash || block.verboseData?.isChainBlock !== true) {
      throw invalidTransaction(
        "Kaspa REST accepting block is not a selected-chain block"
      );
    }
    const evidence = restAcceptedTransactionEvidence(transaction, checkpoint);
    const blockBlueScore = uintStringValue(
      block.header?.blueScore,
      "Kaspa REST accepting block blue score"
    );
    if (blockBlueScore !== evidence.acceptingBlockBlueScore) {
      throw invalidTransaction(
        "Kaspa REST accepting block score conflicts with transaction evidence"
      );
    }
    return evidence;
  }
  async #chainCheckpoint() {
    const blockdag = await this.#json("/info/blockdag");
    if (blockdag.networkName !== "kaspa-testnet-10") {
      throw invalidTransaction(
        `unexpected Kaspa REST network ${blockdag.networkName}`
      );
    }
    const sink = hashValue(blockdag.sink, "Kaspa REST selected-chain sink");
    const block = await this.#json(
      `/blocks/${sink}?includeTransactions=false`
    );
    const reportedHash = block.verboseData?.hash;
    if (reportedHash !== void 0 && hashValue(reportedHash, "Kaspa REST checkpoint block hash") !== sink) {
      throw invalidTransaction(
        "Kaspa REST checkpoint block does not match the selected-chain sink"
      );
    }
    if (block.verboseData?.isChainBlock !== void 0 && block.verboseData.isChainBlock !== true) {
      throw invalidTransaction(
        "Kaspa REST checkpoint is not a selected-chain block"
      );
    }
    return {
      blockHash: sink,
      blueScore: uintStringValue(
        block.header?.blueScore,
        "Kaspa REST checkpoint blue score"
      ),
      daaScore: uintStringValue(
        block.header?.daaScore,
        "Kaspa REST checkpoint DAA score"
      )
    };
  }
  async #transactionAccepted(transactionId) {
    const result = await this.#json(
      "/transactions/acceptance",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({ transactionIds: [transactionId.toLowerCase()] })
      }
    );
    return result.some(
      (entry) => entry.transactionId?.toLowerCase() === transactionId.toLowerCase() && entry.accepted === true
    );
  }
  async #json(path, init = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const requestedUrl = `${this.#baseUrl}${path}`;
      const response = await this.#fetch(requestedUrl, {
        ...init,
        redirect: "error",
        headers: { accept: "application/json" },
        ..."headers" in init ? { headers: { accept: "application/json", ...init.headers } } : {},
        signal: controller.signal
      });
      if (response.status >= 300 && response.status < 400)
        throw invalidTransaction("Kaspa REST redirect is forbidden");
      if (response.redirected || !response.url || response.url !== requestedUrl)
        throw invalidTransaction("Kaspa REST response URL differs from the requested URL");
      if (response.status === 404) throw new RestNotFoundError(path);
      const text = await readBoundedResponseText(
        response,
        this.#maxResponseBytes
      );
      const body = parseJson(text);
      if (!response.ok) {
        const detail = isRecord(body) && typeof body.error === "string" ? `: ${body.error}` : "";
        throw invalidTransaction(
          `Kaspa REST request failed: ${response.status}${detail}`
        );
      }
      return body;
    } finally {
      clearTimeout(timeout);
    }
  }
};
var RestNotFoundError = class extends Error {
};
async function readBoundedResponseText(response, maxBytes) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
    throw invalidTransaction(`Kaspa REST response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw invalidTransaction(`Kaspa REST response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
function sameChainCheckpoint(left, right) {
  return left.blockHash === right.blockHash && left.blueScore === right.blueScore && left.daaScore === right.daaScore;
}
function boundNetwork(client, options, component) {
  const network = parseKaspaNetwork(options.network ?? client.network ?? "kaspa:testnet-10");
  assertMainnetAllowed(network, options.allowMainnet, component);
  if (network === "kaspa:mainnet" && client.network !== network) throw new Error("mainnet chain client needs an explicit matching network identity");
  if (client.network !== void 0 && client.network !== network) throw new Error("chain client network mismatch");
  return network;
}
function assertBoundNetwork(network, expected) {
  if (network !== expected) {
    throw new KaspaX402Error2(
      "invalid_kaspa_x402_network",
      "chain request network does not match configured network"
    );
  }
}
function normalizeRestScript(script) {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(script))
    throw invalidTransaction("Kaspa REST script public key must be byte hex");
  const lower = script.toLowerCase();
  return lower.startsWith("0000") ? lower : `0000${lower}`;
}
function restAcceptedTransactionEvidence(transaction, checkpoint) {
  if (!transaction.is_accepted) {
    throw invalidTransaction("Kaspa REST transaction is not accepted");
  }
  const transactionId = hashValue(
    transaction.transaction_id,
    "Kaspa REST accepted transaction id"
  );
  const acceptingBlockHash = hashValue(
    transaction.accepting_block_hash,
    "Kaspa REST accepting block hash"
  );
  const acceptingBlockBlueScore = uintStringValue(
    transaction.accepting_block_blue_score,
    "Kaspa REST accepting block blue score"
  );
  if (BigInt(checkpoint.blueScore) < BigInt(acceptingBlockBlueScore)) {
    throw invalidTransaction(
      "Kaspa REST accepting block is inconsistent with the selected-chain checkpoint"
    );
  }
  return {
    status: "accepted",
    transactionId,
    acceptingBlockHash,
    acceptingBlockBlueScore,
    // REST proves selected-chain membership at a stable checkpoint, but it
    // does not expose selected-parent depth. Keep the conservative lower bound
    // at one; PNN promotes it only after GetVirtualChainFromBlockV2 proves the
    // configured minimum.
    confirmationCount: 1,
    checkpoint: structuredClone(checkpoint)
  };
}
function transactionOutputAt(transaction, outpoint) {
  if (!transaction?.is_accepted || transaction.transaction_id?.toLowerCase() !== outpoint.txid.toLowerCase() || !Array.isArray(transaction.outputs)) {
    return void 0;
  }
  return transaction.outputs.find(
    (output, position) => restOutputIndex(output, position) === outpoint.index
  );
}
function restOutputIndex(output, position) {
  const value = output.index ?? position;
  const index = Number(value);
  if (!Number.isSafeInteger(index) || index < 0 || index > 4294967295)
    throw invalidTransaction("Kaspa REST output index is invalid");
  return index;
}
function requiredRestScript(output) {
  if (typeof output.script_public_key !== "string")
    throw invalidTransaction("Kaspa REST transaction output script is missing");
  return output.script_public_key;
}
function restOutputCovenant(output) {
  const flatId = normalizeOptionalCovenantId(output.covenant_id);
  const nestedId = normalizeOptionalCovenantId(output.covenant?.covenantId);
  if (flatId && nestedId && flatId !== nestedId)
    throw invalidTransaction("Kaspa REST output covenant ids conflict");
  const covenantId = flatId ?? nestedId;
  if (!covenantId) return void 0;
  const rawAuthorizingInput = output.covenant_authorizing_input ?? output.covenant?.authorizingInput;
  const authorizingInput = Number(rawAuthorizingInput);
  if (!Number.isSafeInteger(authorizingInput) || authorizingInput < 0 || authorizingInput > 65535) {
    throw invalidTransaction(
      "Kaspa REST output covenant authorizing input is invalid"
    );
  }
  return { authorizingInput, covenantId };
}
function restInputCovenantId(input) {
  const snake = normalizeOptionalCovenantId(input.covenant_id);
  const camel = normalizeOptionalCovenantId(input.covenantId);
  if (snake && camel && snake !== camel)
    throw invalidTransaction("Kaspa REST input covenant ids conflict");
  return snake ?? camel;
}
function restInputOutpoint(input) {
  if (typeof input.previous_outpoint_hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(input.previous_outpoint_hash)) {
    return void 0;
  }
  const index = Number(input.previous_outpoint_index);
  if (!Number.isSafeInteger(index) || index < 0 || index > 4294967295)
    return void 0;
  return { txid: input.previous_outpoint_hash.toLowerCase(), index };
}
function optionalCovenantId(value) {
  const covenantId = normalizeOptionalCovenantId(value);
  return covenantId ? { covenantId } : {};
}
function normalizeOptionalCovenantId(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  if (typeof value !== "string" || !isNonzeroHash32(value))
    throw invalidTransaction("Kaspa covenant id must be non-zero 32-byte hex");
  return value.toLowerCase();
}
function isNonzeroHash32(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value) && !/^0{64}$/i.test(value);
}
function outpointKey(outpoint) {
  return `${outpoint.txid.toLowerCase()}:${outpoint.index}`;
}
function sameOutpoint2(left, right) {
  return left.txid.toLowerCase() === right.txid.toLowerCase() && left.index === right.index;
}
function parseSafeTransactionArtifact(transaction) {
  if (transaction.length > MAX_SAFE_TRANSACTION_ARTIFACT_CHARS) {
    throw invalidTransaction(
      "exact transaction artifact exceeds the 128 KiB limit"
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(transaction);
  } catch {
    throw invalidTransaction(
      "exact transaction artifact is not valid safe JSON"
    );
  }
  if (!isRecord(parsed))
    throw invalidTransaction(
      "exact transaction artifact must be a JSON object"
    );
  const inputValues = arrayValue(parsed.inputs, "inputs");
  const outputValues = arrayValue(parsed.outputs, "outputs");
  if (inputValues.length > MAX_SAFE_TRANSACTION_INPUTS)
    throw invalidTransaction("exact transaction has too many inputs");
  if (outputValues.length > MAX_SAFE_TRANSACTION_OUTPUTS)
    throw invalidTransaction("exact transaction has too many outputs");
  const inputs = inputValues.map(
    (input, index) => parseSafeInput(input, index)
  );
  const seenInputs = /* @__PURE__ */ new Set();
  for (const input of inputs) {
    const key = `${input.transactionId.toLowerCase()}:${input.index}`;
    if (seenInputs.has(key)) {
      throw invalidTransaction(
        "exact transaction contains a duplicate input outpoint"
      );
    }
    seenInputs.add(key);
  }
  const outputs = outputValues.map(
    (output, index) => parseSafeOutput(output, index)
  );
  if (inputs.length === 0)
    throw invalidTransaction("exact transaction artifact must have inputs");
  if (outputs.length === 0)
    throw invalidTransaction("exact transaction artifact must have outputs");
  return {
    id: hashValue(parsed.id, "transaction id"),
    version: uint32Value(parsed.version, "transaction version"),
    inputs,
    outputs,
    ...parsed.lockTime !== void 0 ? { lockTime: uintStringValue(parsed.lockTime, "lockTime") } : {},
    ...parsed.subnetworkId !== void 0 ? { subnetworkId: hexValue(parsed.subnetworkId, "subnetworkId") } : {},
    ...parsed.gas !== void 0 ? { gas: uintStringValue(parsed.gas, "gas") } : {},
    ...parsed.payload !== void 0 ? { payload: hexValue(parsed.payload, "payload") } : {},
    ...parsed.storageMass !== void 0 ? { storageMass: uintStringValue(parsed.storageMass, "storageMass") } : {}
  };
}
function assertStandardNativeTransactionEnvelope(transaction, maxFeeSompi) {
  if (transaction.version !== 0)
    throw invalidTransaction("standard-native transaction version must be 0");
  if ((transaction.lockTime ?? "0") !== "0")
    throw invalidTransaction("standard-native transaction lockTime must be 0");
  if ((transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID) !== NATIVE_SUBNETWORK_ID) {
    throw invalidTransaction(
      "standard-native transaction must use the native subnetwork"
    );
  }
  if ((transaction.gas ?? "0") !== "0")
    throw invalidTransaction("standard-native transaction gas must be 0");
  if ((transaction.payload ?? "") !== "")
    throw invalidTransaction(
      "standard-native transaction payload must be empty"
    );
  if (transaction.inputs.length === 0)
    throw invalidTransaction(
      "standard-native transaction must have payer inputs"
    );
  if (transaction.outputs.length < 1 || transaction.outputs.length > 2) {
    throw invalidTransaction(
      "standard-native transaction must contain merchant output and optional change only"
    );
  }
  for (const [index, input] of transaction.inputs.entries()) {
    if (input.computeBudget !== void 0 && input.computeBudget !== 0)
      throw invalidTransaction(
        `standard-native input ${index} cannot carry a non-zero compute budget`
      );
    if (input.sigOpCount !== 1)
      throw invalidTransaction(
        `standard-native input ${index} sigOpCount must be 1`
      );
    if (!input.utxo.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `standard-native input ${index} script version must be 0`
      );
  }
  for (const [index, output] of transaction.outputs.entries()) {
    if (!output.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `standard-native output ${index} script version must be 0`
      );
    if (output.covenant !== null)
      throw invalidTransaction(
        `standard-native output ${index} cannot carry a covenant`
      );
  }
  if (transaction.storageMass === void 0)
    throw invalidTransaction(
      "standard-native transaction must commit contextual storage mass"
    );
  const storageMass = calculateKaspaStorageMass({
    inputs: transaction.inputs.map((input) => ({
      amount: input.utxo.amount,
      scriptPublicKey: input.utxo.scriptPublicKey,
      hasCovenant: false
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      hasCovenant: false
    }))
  });
  if (BigInt(transaction.storageMass) !== storageMass) {
    throw invalidTransaction(
      "standard-native transaction storage mass does not match contextual KIP-9 mass"
    );
  }
  const inputAmount = transaction.inputs.reduce(
    (total, input) => total + BigInt(input.utxo.amount),
    0n
  );
  const outputAmount = transaction.outputs.reduce(
    (total, output) => total + BigInt(output.value),
    0n
  );
  if (outputAmount > inputAmount)
    throw invalidTransaction("standard-native outputs exceed input amounts");
  const fee = inputAmount - outputAmount;
  if (fee > maxFeeSompi)
    throw invalidTransaction(
      "standard-native transaction fee exceeds the configured maximum"
    );
}
function assertAdditiveTransactionEnvelope(transaction, maxFeeSompi) {
  if (transaction.version !== 1)
    throw invalidTransaction("additive exact transaction version must be 1");
  if ((transaction.lockTime ?? "0") !== "0")
    throw invalidTransaction("additive exact transaction lockTime must be 0");
  if ((transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID) !== NATIVE_SUBNETWORK_ID) {
    throw invalidTransaction(
      "additive exact transaction must use the native subnetwork"
    );
  }
  if ((transaction.gas ?? "0") !== "0")
    throw invalidTransaction("additive exact transaction gas must be 0");
  if ((transaction.payload ?? "") !== "")
    throw invalidTransaction(
      "additive exact transaction payload must be empty"
    );
  if (transaction.inputs.length < 2)
    throw invalidTransaction(
      "additive exact requires the head input and payer funding inputs"
    );
  if (transaction.outputs.length < 1 || transaction.outputs.length > 2) {
    throw invalidTransaction(
      "additive exact permits only the successor and optional payer change"
    );
  }
  for (const [index, input] of transaction.inputs.entries()) {
    if (input.sigOpCount !== 0)
      throw invalidTransaction(
        `additive exact input ${index} sigOpCount must be 0`
      );
    const expectedBudget = index === 0 ? 0 : 10;
    if (input.computeBudget !== expectedBudget) {
      throw invalidTransaction(
        `additive exact input ${index} compute budget must be ${expectedBudget}`
      );
    }
    if (!input.utxo.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `additive exact input ${index} script version must be 0`
      );
  }
  for (const [index, output] of transaction.outputs.entries()) {
    if (!output.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `additive exact output ${index} script version must be 0`
      );
    if (output.covenant !== null)
      throw invalidTransaction(
        `additive exact output ${index} cannot carry a covenant`
      );
  }
  if (transaction.storageMass === void 0)
    throw invalidTransaction(
      "additive exact transaction must commit contextual storage mass"
    );
  const storageMass = calculateKaspaStorageMass({
    inputs: transaction.inputs.map((input) => ({
      amount: input.utxo.amount,
      scriptPublicKey: input.utxo.scriptPublicKey,
      hasCovenant: false
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      hasCovenant: false
    }))
  });
  if (BigInt(transaction.storageMass) !== storageMass) {
    throw invalidTransaction(
      "additive exact transaction storage mass does not match contextual KIP-9 mass"
    );
  }
  const inputAmount = transaction.inputs.reduce(
    (total, input) => total + BigInt(input.utxo.amount),
    0n
  );
  const outputAmount = transaction.outputs.reduce(
    (total, output) => total + BigInt(output.value),
    0n
  );
  if (outputAmount > inputAmount)
    throw invalidTransaction("additive exact outputs exceed input amounts");
  if (inputAmount - outputAmount > maxFeeSompi)
    throw invalidTransaction(
      "additive exact transaction fee exceeds the configured maximum"
    );
}
function exactV0ReferenceTransaction(transaction) {
  if (transaction.version !== 0)
    throw invalidTransaction("standard-native transaction version must be 0");
  return {
    version: 0,
    inputs: transaction.inputs.map((input) => ({
      previousOutpoint: { txid: input.transactionId, index: input.index },
      signatureScript: input.signatureScript,
      sequence: input.sequence,
      sigOpCount: input.sigOpCount,
      utxo: { ...input.utxo }
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      covenant: output.covenant
    })),
    lockTime: transaction.lockTime ?? "0",
    subnetworkId: transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID,
    gas: transaction.gas ?? "0",
    payload: transaction.payload ?? "",
    ...transaction.storageMass !== void 0 ? { storageMass: transaction.storageMass } : {}
  };
}
function exactV1ReferenceTransaction(transaction) {
  if (transaction.version !== 1 || transaction.storageMass === void 0) {
    throw invalidTransaction(
      "additive exact transaction must be version 1 with contextual storage mass"
    );
  }
  return {
    version: 1,
    inputs: transaction.inputs.map((input, index) => {
      if (input.computeBudget === void 0)
        throw invalidTransaction(
          `additive exact input ${index} is missing compute budget`
        );
      return {
        previousOutpoint: { txid: input.transactionId, index: input.index },
        signatureScript: input.signatureScript,
        sequence: input.sequence,
        computeBudget: input.computeBudget,
        utxo: {
          amount: input.utxo.amount,
          scriptPublicKey: input.utxo.scriptPublicKey,
          blockDaaScore: "0",
          isCoinbase: false,
          covenantId: null
        }
      };
    }),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      covenant: output.covenant
    })),
    lockTime: transaction.lockTime ?? "0",
    subnetworkId: transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID,
    gas: transaction.gas ?? "0",
    payload: transaction.payload ?? "",
    mass: transaction.storageMass,
    estimatedSerializedSize: 0
  };
}
function parseSafeInput(value, position) {
  if (!isRecord(value))
    throw invalidTransaction(`transaction input ${position} must be an object`);
  const previous = isRecord(value.previousOutpoint) ? value.previousOutpoint : value;
  const utxo = isRecord(value.utxo) ? value.utxo : void 0;
  if (!utxo)
    throw invalidTransaction(
      `transaction input ${position} is missing UTXO evidence`
    );
  return {
    transactionId: hashValue(
      previous.transactionId,
      `transaction input ${position} outpoint transactionId`
    ),
    index: uint32Value(
      previous.index,
      `transaction input ${position} outpoint index`
    ),
    sequence: uintStringValue(
      value.sequence,
      `transaction input ${position} sequence`
    ),
    sigOpCount: uint32Value(
      value.sigOpCount,
      `transaction input ${position} sigOpCount`
    ),
    ...value.computeBudget !== void 0 ? {
      computeBudget: uint32Value(
        value.computeBudget,
        `transaction input ${position} computeBudget`
      )
    } : {},
    signatureScript: hexValue(
      value.signatureScript,
      `transaction input ${position} signatureScript`
    ),
    utxo: {
      amount: uintStringValue(
        utxo.amount,
        `transaction input ${position} utxo amount`
      ),
      scriptPublicKey: serializedScriptValue(
        utxo.scriptPublicKey,
        `transaction input ${position} utxo scriptPublicKey`
      )
    }
  };
}
function parseSafeOutput(value, position) {
  if (!isRecord(value))
    throw invalidTransaction(
      `transaction output ${position} must be an object`
    );
  if (value.covenant !== void 0 && value.covenant !== null) {
    throw invalidTransaction(
      `transaction output ${position} covenant must be null`
    );
  }
  return {
    value: uintStringValue(value.value, `transaction output ${position} value`),
    scriptPublicKey: serializedScriptValue(
      value.scriptPublicKey,
      `transaction output ${position} scriptPublicKey`
    ),
    covenant: null
  };
}
function restSubmitTransactionFromSafe(transaction) {
  return {
    version: transaction.version,
    inputs: transaction.inputs.map((input) => ({
      previousOutpoint: {
        transactionId: input.transactionId,
        index: input.index
      },
      signatureScript: input.signatureScript,
      sequence: input.sequence,
      sigOpCount: input.sigOpCount,
      ...input.computeBudget !== void 0 ? { computeBudget: input.computeBudget } : {}
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: restScriptPublicKey(output.scriptPublicKey)
    })),
    ...transaction.lockTime !== void 0 ? { lockTime: transaction.lockTime } : {},
    ...transaction.subnetworkId !== void 0 ? { subnetworkId: transaction.subnetworkId } : {},
    ...transaction.gas !== void 0 ? { gas: transaction.gas } : {},
    ...transaction.payload !== void 0 ? { payload: transaction.payload } : {}
  };
}
function restScriptPublicKey(serialized) {
  if (serialized.length < 4)
    throw invalidTransaction("serialized script public key is too short");
  return {
    version: Number.parseInt(serialized.slice(0, 4), 16),
    scriptPublicKey: serialized.slice(4)
  };
}
function assertChainTransactionMatchesSafe(chain, safe) {
  if (chain.transaction_id?.toLowerCase() !== safe.id)
    throw invalidTransaction(
      "accepted transaction id does not match exact artifact"
    );
  if (chain.version !== void 0 && chain.version !== safe.version)
    throw invalidTransaction(
      "accepted transaction version does not match exact artifact"
    );
  if (chain.lock_time != null && String(chain.lock_time) !== (safe.lockTime ?? "0")) {
    throw invalidTransaction(
      "accepted transaction lockTime does not match exact artifact"
    );
  }
  if (chain.subnetwork_id != null && chain.subnetwork_id.toLowerCase() !== (safe.subnetworkId ?? NATIVE_SUBNETWORK_ID)) {
    throw invalidTransaction(
      "accepted transaction subnetwork does not match exact artifact"
    );
  }
  if (chain.gas != null && String(chain.gas) !== (safe.gas ?? "0")) {
    throw invalidTransaction(
      "accepted transaction gas does not match exact artifact"
    );
  }
  if (chain.payload != null && chain.payload.toLowerCase() !== (safe.payload ?? "")) {
    throw invalidTransaction(
      "accepted transaction payload does not match exact artifact"
    );
  }
  if (!Array.isArray(chain.inputs) || chain.inputs.length !== safe.inputs.length) {
    throw invalidTransaction(
      "accepted transaction inputs do not match exact artifact"
    );
  }
  if (!Array.isArray(chain.outputs) || chain.outputs.length !== safe.outputs.length) {
    throw invalidTransaction(
      "accepted transaction outputs do not match exact artifact"
    );
  }
  for (let index = 0; index < safe.inputs.length; index += 1) {
    const expected = safe.inputs[index];
    const actual = chain.inputs[index];
    if (!actual)
      throw invalidTransaction("accepted transaction input is missing");
    if (actual.previous_outpoint_hash?.toLowerCase() !== expected.transactionId) {
      throw invalidTransaction(
        "accepted transaction input outpoint does not match exact artifact"
      );
    }
    if (Number(actual.previous_outpoint_index) !== expected.index) {
      throw invalidTransaction(
        "accepted transaction input index does not match exact artifact"
      );
    }
    if (typeof actual.signature_script === "string" && actual.signature_script.toLowerCase() !== expected.signatureScript) {
      throw invalidTransaction(
        "accepted transaction signature script does not match exact artifact"
      );
    }
    if (actual.sequence != null && String(actual.sequence) !== expected.sequence) {
      throw invalidTransaction(
        "accepted transaction sequence does not match exact artifact"
      );
    }
    if (actual.sig_op_count !== void 0 && Number(actual.sig_op_count) !== expected.sigOpCount) {
      throw invalidTransaction(
        "accepted transaction sigOpCount does not match exact artifact"
      );
    }
    const expectedComputeBudget = safe.version === 0 ? expected.computeBudget ?? 0 : expected.computeBudget;
    const actualComputeBudget = safe.version === 0 ? Number(actual.compute_budget ?? 0) : actual.compute_budget == null ? void 0 : Number(actual.compute_budget);
    if (expectedComputeBudget === void 0 || actualComputeBudget === void 0 || actualComputeBudget !== expectedComputeBudget) {
      throw invalidTransaction(
        "accepted transaction computeBudget does not match exact artifact"
      );
    }
  }
  for (let index = 0; index < safe.outputs.length; index += 1) {
    const expected = safe.outputs[index];
    const actual = chain.outputs.find((output) => output.index === index) ?? chain.outputs[index];
    if (!actual)
      throw invalidTransaction("accepted transaction output is missing");
    if (String(actual.amount) !== expected.value) {
      throw invalidTransaction(
        "accepted transaction output amount does not match exact artifact"
      );
    }
    if (typeof actual.script_public_key === "string" && normalizeRestScript(actual.script_public_key) !== expected.scriptPublicKey) {
      throw invalidTransaction(
        "accepted transaction output script does not match exact artifact"
      );
    }
  }
}
function arrayValue(value, label) {
  if (!Array.isArray(value))
    throw invalidTransaction(`transaction ${label} must be an array`);
  return value;
}
function hashValue(value, label) {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value))
    throw invalidTransaction(`${label} must be 32-byte hex`);
  return value.toLowerCase();
}
function hexValue(value, label) {
  if (typeof value !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(value))
    throw invalidTransaction(`${label} must be byte hex`);
  return value.toLowerCase();
}
function serializedScriptValue(value, label) {
  const hex = hexValue(value, label);
  if (hex.length < 4)
    throw invalidTransaction(`${label} must include a uint16 version prefix`);
  return hex;
}
function uint32Value(value, label) {
  const text = uintStringValue(value, label);
  const bigint = BigInt(text);
  if (bigint > 0xffffffffn)
    throw invalidTransaction(`${label} exceeds uint32`);
  return Number(bigint);
}
function uintStringValue(value, label) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0)
      throw invalidTransaction(`${label} must be a safe unsigned integer`);
    return String(value);
  }
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value))
    throw invalidTransaction(`${label} must be an unsigned integer`);
  if (BigInt(value) > U64_MAX)
    throw invalidTransaction(`${label} exceeds uint64`);
  return value;
}
function parseJson(text) {
  if (!text) return void 0;
  try {
    return JSON.parse(text);
  } catch {
    return void 0;
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function invalidTransaction(message) {
  return new KaspaX402Error2("invalid_kaspa_transaction", message);
}
function isDuplicateTransactionError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(already|duplicate|known|mempool|accepted)\b/i.test(message);
}
async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
export {
  DurableGatewayLockManager,
  GatewayLedger,
  KaspaRestClient,
  NativeAddressCodec,
  ScriptAddressBook,
  VerifiedExactSettlementReconciler,
  VerifiedExactTransactionVerifier,
  VerifiedKaspaChainProvider,
  addressForScriptPublicKey,
  scriptPublicKeyForAddress
};
