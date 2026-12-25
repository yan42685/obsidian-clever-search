import { Notice, TFile, type TAbstractFile } from "obsidian";
import { THIS_PLUGIN } from "src/globals/constants";
import { devOption } from "src/globals/dev-option";
import { EventEnum } from "src/globals/enums";
import { OuterSetting } from "src/globals/plugin-setting";
import type {
  BaseIndexedFileRef,
  DocRef,
  FileItemFreshnessReason,
  FileItemFreshnessState,
  FileItemSnapshotSource,
  IndexedDocument,
} from "src/globals/search-types";
import type CleverSearch from "src/main";
import {
  Database,
  LEXICAL_QUERY_EVIDENCE_READY_VERSION,
  type DatabaseOpenRecoveryReport,
  type DocRegistryRow,
  type LexicalColdEvidenceStorageBreakdown,
} from "src/services/database/database";

import {
  HybridDisabledError,
  NoApiKeyError,
  WeeklyTokenLimitExceededError,
} from "src/services/search/hybrid/embedder";
import {
  getHybridProfileMetric,
  profileHybridStage,
} from "src/services/search/hybrid/hybrid-profiler";
import {
  buildHybridGenerationKey,
  type HybridIndexedFileRef,
} from "src/services/search/hybrid/hybrid-store";
import { runHybridStorageGc } from "src/services/search/hybrid/hybrid-storage-gc";
import {
  normalizeHybridIndexedFileState,
} from "src/services/search/hybrid/hybrid-consistency";
import {
  buildHybridStoredPathInspection,
  collectHybridStoredPathSummaries,
  inspectHybridStoredPaths,
  type HybridStoredPathSummary,
} from "src/services/search/hybrid/hybrid-storage-inspector";
import { hashStableText } from "src/services/search/hybrid/incremental-reuse";
import {
  retryAsync,
  runWeightedTasks,
} from "src/services/search/hybrid/runtime-control";
import type { FileSearchEngine } from "src/services/search/file-search-engine";
import { LexicalEngine } from "src/services/search/lexical-engine";
import { hasLegacyOversizedShards } from "src/services/search/coverage-lexical-v3/legacy-shard-detection";
import type {
  PersistentFileIndexRecoveryPlan,
  SerializedFileSearchIndex,
} from "src/services/search/file-search-engine";
import type { CoverageLexicalV3RuntimeMemoryBreakdown } from "src/services/search/coverage-lexical-v3";
import { type FileSnapshotRuntimeMemoryEstimate, FileSnapshotStore } from "src/services/search/shared/file-snapshot-store";
import { Tokenizer } from "src/services/search/tokenizer";
import { eventBus, type EventCallback } from "src/utils/event-bus";
import { FileUtil } from "src/utils/file-util";
import { logger } from "src/utils/logger";
import {
  getInstance,
  isDevEnvironment,
  monitorDecorator,
  MyLib,
} from "src/utils/my-lib";
import { singleton } from "tsyringe";
import { MyNotice } from "../transformed-api";
import { t, type LocaleKey } from "../translations/locale-helper";
import { SearchService } from "../search-service";
import { DataProvider, type IndexedDocumentFailure } from "./data-provider";
import {
  fromLexicalMutationJournalRow,
  fromPendingDocOperationRow,
  DocDeleteOperation,
  DocMoveOperation,
  type FlushedDocOperationBatch,
  type DocOperation,
  DocUpsertOperation,
  type LexicalMutationJournalRow,
  type PendingDocOperationRow,
  type ReducedDocOperationBatch,
  reduceDocOperations,
  toLexicalMutationJournalRow,
  toPendingDocOperationRow,
  DocOperationBuffer,
} from "./doc-operation-buffer";
import { FileWatcher } from "./file-watcher";
import {
  buildIndexRecoveryStateId,
  type HybridRepairMode,
  type IndexRecoveryStateRow,
} from "./index-recovery-state";
import { buildIndexArtifactStateId } from "./index-artifact-state";
import { DirtyArtifactCoordinator } from "./dirty-artifact-coordinator";
import {
  HybridBootstrapCoordinator,
  type HybridBootstrapPlan,
  type HybridIndexFailure,
  type HybridIndexProgress,
  type HybridProgressReporter,
  type HybridBootstrapSummary,
  type HybridRepairTask,
  type HybridStorageRepairReport,
} from "./hybrid-bootstrap-coordinator";
import { HybridRecoveryCoordinator } from "./hybrid-recovery-coordinator";
import { planIndexedFileSetChanges } from "./hybrid-file-set-planner";
import type { HybridFailedEmbeddingSummary } from "./hybrid-embedding-recovery-manager";
import {
  buildHybridAvailabilityState,
  buildLexicalAvailabilityState,
  resolveHybridHealthSummaryState,
} from "./search-availability";
import type {
  HybridAvailabilityState,
  HybridHealthSummaryState,
  LexicalAvailabilityState,
  SearchBootstrapState,
} from "./search-availability";

type LexicalIndexFailure = IndexedDocumentFailure;

type LexicalAddDocumentsResult = {
  indexedFiles: TFile[];
  failures: LexicalIndexFailure[];
};

type PreparedLexicalDocumentsResult = LexicalAddDocumentsResult & {
  documents: IndexedDocument[];
};

type LexicalStartupMove = {
  oldPath: string;
  file: TFile;
};

type HybridPreflightReport = {
  totalBytes: number;
  filesToAdd: number;
  filesToDelete: number;
  largeFiles: TFile[];
  largestFile: TFile | null;
  sharedSnapshotBytes: number;
  estimatedHybridBytes: number;
  currentHybridBytes: number;
  projectedUsageRatio: number | null;
};

type HybridRuntimeQueryGateState = "blocked" | "open";
export type {
  HybridAvailabilityState,
  HybridHealthSummaryState,
  LexicalAvailabilityState,
  SearchBootstrapState,
};

type SearchBootstrapPhase = "restore" | "heal";
type SearchBootstrapComponent = "lexical" | "hybrid";

type SearchBootstrapComponentMetrics = {
  restoreStartedAt: number | null;
  restoreCompletedAt: number | null;
  healStartedAt: number | null;
  healCompletedAt: number | null;
  restoreMs: number | null;
  healMs: number | null;
};

export type SearchBootstrapMetrics = {
  startedAt: number;
  searchableAt: number | null;
  commitStartedAt: number | null;
  commitCompletedAt: number | null;
  searchableMs: number | null;
  commitMs: number | null;
  commitPending: boolean;
  commitFailed: boolean;
  lexical: SearchBootstrapComponentMetrics;
  hybrid: SearchBootstrapComponentMetrics;
};

type LexicalBootstrapPlan = {
  needsFullReindex: boolean;
  needsRefHeal: boolean;
  persistentRecoveryPlan?: PersistentFileIndexRecoveryPlan | null;
};

export type HybridDeferredEmbeddingSummary = {
  deferredCount: number;
  readyCount: number;
  nextEligibleAt: number | null;
  totalFiles: number;
};

type HybridRefreshOptions = {
  forceRefresh?: boolean;
  syncFileSetWithoutEmbedding?: boolean;
};

type DataManagerInitOptions = {
  suppressCompletionNotice?: boolean;
};

type FileBatchLimit = {
  maxFiles: number;
  maxBytes: number;
};

type HybridRefreshResult = {
  hadWork: boolean;
  failedFiles: number;
  fallbackNoticeKey: LocaleKey | null;
};

type SearchBootstrapCompletionSummary = {
  databaseUpgradeDetected: boolean;
  lexicalRebuilt: boolean;
  hybridWorked: boolean;
  hybridFailed: boolean;
};

export type HybridFreshnessSummary = {
  processingFileCount: number;
  staleFileCount: number;
  repairFileCount: number;
  totalTrackedFiles: number;
  processingSamplePaths: string[];
  staleSamplePaths: string[];
  repairSamplePaths: string[];
  updatedAt: number;
};

export type HybridFileFreshness = {
  state: FileItemFreshnessState;
  reason: FileItemFreshnessReason;
  snapshotGeneration?: number;
  snapshotSource: FileItemSnapshotSource;
};

type HybridFreshnessSnapshot = {
  trackedFiles: readonly TFile[];
  processingPathSet: Set<string>;
  stalePathSet: Set<string>;
  repairPaths: Set<string>;
  repairSamplePaths: string[];
};

export type HybridHealthSummary = {
  state: HybridHealthSummaryState;
  trackedFileCount: number;
  storedPathCount: number;
  indexedFileRefCount: number;
  readyFileCount: number;
  lexicalOnlyFileCount: number;
  unstableFileCount: number;
  processingFileCount: number;
  staleFileCount: number;
  repairFileCount: number;
  processingSamplePaths: string[];
  staleSamplePaths: string[];
  repairSamplePaths: string[];
  currentAlignedSnapshotCount: number;
  shadowAlignedSnapshotCount: number;
  shadowMismatchCount: number;
  shadowMismatchSamplePaths: string[];
  failedEmbeddingCount: number;
  deferredEmbeddingCount: number;
  updatedAt: number;
};

const HYBRID_FRESHNESS_SAMPLE_LIMIT = 3;
const HYBRID_HEALTH_SAMPLE_LIMIT = 5;

function appendPathSample(
  samples: string[],
  path: string,
  limit: number,
): void {
  if (samples.length >= limit || samples.includes(path)) {
    return;
  }
  samples.push(path);
}

function hasStoredHybridPathData(summary: HybridStoredPathSummary): boolean {
  return (
    summary.chunkCount > 0 ||
    summary.currentSnapshotGeneration !== undefined ||
    summary.shadowSnapshotGeneration !== undefined ||
    summary.vectorInfo !== undefined ||
    summary.indexedFileRef !== undefined
  );
}

class HybridIndexProgressNotice {
  private readonly notice: MyNotice;
  private lastRenderAt = 0;
  private hidden = false;

  constructor(private readonly onHide?: (notice: HybridIndexProgressNotice) => void) {
    this.notice = new MyNotice("Hybrid indexing...", 0);
  }

  update(progress: HybridIndexProgress, force = false) {
    if (this.hidden) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastRenderAt < 400) {
      return;
    }
    this.lastRenderAt = now;
    this.notice.setText(this.buildMessage(progress));
  }

  hide() {
    if (this.hidden) {
      return;
    }
    this.hidden = true;
    this.notice.hide();
    this.onHide?.(this);
  }

  private buildMessage(progress: HybridIndexProgress): string {
    const repairLabel = progress.repairedPaths > 0
      ? `, stored repairs ${progress.repairedPaths}`
      : "";
    const fileProgressLabel =
      progress.stage === "index"
        ? `done ${progress.processedFiles}, running ${progress.activeFiles ?? 0}, total ${progress.totalFiles}`
        : `${progress.processedFiles}/${progress.totalFiles} files`;
    if (progress.stage === "repair") {
      return `Hybrid self-healing: repaired ${progress.repairedPaths} stored file state(s). Preparing reindex... ${this.buildTokenLabel(progress.sessionTokens)}`;
    }
    if (progress.stage === "done") {
      if (progress.totalFiles === 0) {
        return `Hybrid self-healing finished: repaired ${progress.repairedPaths} stored file state(s), semantic failed ${progress.failedFiles}. ${this.buildTokenLabel(progress.sessionTokens)}`;
      }
      return `Hybrid indexing finished: ${formatBytesLabel(progress.processedBytes)} / ${formatBytesLabel(progress.totalBytes)} processed (${progress.processedFiles}/${progress.totalFiles} files)${repairLabel}, semantic failed ${progress.failedFiles}. ${this.buildTokenLabel(progress.sessionTokens)}`;
    }
    return `Hybrid indexing: ${formatBytesLabel(progress.processedBytes)} / ${formatBytesLabel(progress.totalBytes)} processed (${fileProgressLabel})${repairLabel}, semantic failed ${progress.failedFiles}. ${this.buildTokenLabel(progress.sessionTokens)}`;
  }

  private buildTokenLabel(tokens: number): string {
    return `Session tokens ${tokens}`;
  }
}

type LexicalIndexProgress =
  | {
      stage: "reading";
      processedFiles: number;
      totalFiles: number;
    }
  | {
      stage: "building";
      phase: "pass1" | "pass2" | "merge";
      processedBytes?: number;
      totalBytes?: number;
      processedFiles?: number;
      totalFiles?: number;
    }
  | {
      stage: "writing_snapshot";
    };

class LexicalIndexProgressNotice {
  private readonly notice: MyNotice;

  constructor(progress: LexicalIndexProgress) {
    this.notice = new MyNotice(this.buildMessage(progress), 0);
  }

  update(progress: LexicalIndexProgress): void {
    this.notice.setText(this.buildMessage(progress));
  }

  hide(): void {
    this.notice.hide();
  }

  private buildMessage(progress: LexicalIndexProgress): string {
    if (progress.stage === "reading") {
      return `Reading documents: ${progress.processedFiles} / ${progress.totalFiles} files`;
    }
    if (progress.stage === "building") {
      const fileProgress =
        progress.processedFiles !== undefined && progress.totalFiles !== undefined
          ? ` (${progress.processedFiles}/${progress.totalFiles} files)`
          : "";
      if (
        progress.phase === "pass2" &&
        progress.processedBytes !== undefined &&
        progress.totalBytes !== undefined
      ) {
        return `Building Coverage V3 index: pass2 ${formatBytesLabel(progress.processedBytes)} / ${formatBytesLabel(progress.totalBytes)}${fileProgress}`;
      }
      if (progress.phase === "merge") {
        return "Merging postings";
      }
      return `Building Coverage V3 index: ${progress.phase}${fileProgress}`;
    }
    return "Writing snapshot";
  }
}

function formatBytesLabel(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

@singleton()
export class DataManager {
  private static readonly HYBRID_INDEX_MAX_RETRIES = 3;
  private static readonly HYBRID_INDEX_RETRY_DELAY_MS = 1500;
  private static readonly HYBRID_TABLE_SCAN_BATCH_SIZE = 512;
  private static readonly LEXICAL_REINDEX_BATCH_SIZE = 64;
  private static readonly LEXICAL_REINDEX_MAX_BYTES = 8 * 1024 * 1024;
  private static readonly HYBRID_LARGE_FILE_BYTES = 1024 * 1024;
  private static readonly HYBRID_PRECHECK_NOTICE_BYTES = 64 * 1024 * 1024;
  private static readonly HYBRID_QUOTA_WARN_RATIO = 0.7;
  private static readonly HYBRID_STORAGE_RATIO_FALLBACK = 1.6;
  private static readonly HYBRID_STORAGE_RATIO_MIN = 0.8;
  private static readonly HYBRID_STORAGE_RATIO_MAX = 4.0;
  private static readonly HYBRID_QWEN_IN_FLIGHT_BYTES_BUDGET = 2 * 1024 * 1024;
  private static readonly HYBRID_OPENAI_IN_FLIGHT_BYTES_BUDGET = 4 * 1024 * 1024;
  private static readonly HYBRID_QWEN_INDEX_CONCURRENCY_FLOOR = 10;
  private static readonly HYBRID_QWEN_INDEX_CONCURRENCY_MAX = 16;
  private static readonly HYBRID_OPENAI_INDEX_CONCURRENCY_FLOOR = 32;
  private static readonly HYBRID_OPENAI_INDEX_CONCURRENCY_MAX = 48;
  private static readonly LEXICAL_SNAPSHOT_FLUSH_DEBOUNCE_MS = 10_000;
  private static readonly LEXICAL_SNAPSHOT_FLUSH_MAX_AGE_MS = 60_000;
  private static readonly LEXICAL_SNAPSHOT_FLUSH_PATH_THRESHOLD = 24;
  private static readonly LEXICAL_SNAPSHOT_FLUSH_BYTES_THRESHOLD = 768 * 1024;
  private plugin: CleverSearch = getInstance(THIS_PLUGIN);
  private database = getInstance(Database);
  private dataProvider = getInstance(DataProvider);
  private setting = getInstance(OuterSetting);
  private lexicalEngine = getInstance(LexicalEngine);
  private fileSnapshotStore = getInstance(FileSnapshotStore);
  private tokenizer = getInstance(Tokenizer);
  private shouldForceRefresh = false;
  private isLexicalEngineUpToDate = false;
  private lexicalIndexedFileRefsLoaded = false;
  private lexicalIndexedFileRefsByPath = new Map<string, BaseIndexedFileRef>();
  private lexicalStartupFingerprintDriftPaths = new Set<string>();
  private readonly lexicalSnapshotCoordinator = new DirtyArtifactCoordinator({
    engine: "lexical",
    artifact: "snapshot",
    reason: "runtime-lexical-dirty",
    markerId: buildIndexArtifactStateId("lexical", "snapshot"),
    stateTable: this.database.db.indexArtifactState,
    supportsDirtyTracking: () =>
      this.lexicalEngine.supportsSerializedFileIndex() ||
      this.lexicalEngine.supportsPersistentFileIndex(),
    estimatePathBytes: (path) =>
      Math.max(0, this.dataProvider.getFileByPath(path)?.stat.size ?? 0),
    persistArtifact: async () => await this.writeLexicalSearchSnapshotArtifact(),
    debounceMs: DataManager.LEXICAL_SNAPSHOT_FLUSH_DEBOUNCE_MS,
    maxAgeMs: DataManager.LEXICAL_SNAPSHOT_FLUSH_MAX_AGE_MS,
    pathThreshold: DataManager.LEXICAL_SNAPSHOT_FLUSH_PATH_THRESHOLD,
    bytesThreshold: DataManager.LEXICAL_SNAPSHOT_FLUSH_BYTES_THRESHOLD,
  });
  private hybridRuntimeQueryGate: HybridRuntimeQueryGateState = "blocked";
  private lexicalBootstrapState: SearchBootstrapState = "blocked";
  private hybridBootstrapState: SearchBootstrapState = "blocked";
  private searchBootstrapMetrics: SearchBootstrapMetrics | null = null;
  private searchBootstrapCommitTask: Promise<void> | null = null;
  private indexRefreshQueue: Promise<void> = Promise.resolve();
  private fullRebuildTask: Promise<void> | null = null;
  private refreshingIndexes = false;
  private readonly hybridRepairQueue = new Map<string, HybridRepairTask>();
  private readonly hybridRepairInFlightPaths = new Set<string>();
  private readonly hybridRepairPendingPersistPaths = new Set<string>();
  private hybridRepairFlushTimer: NodeJS.Timeout | null = null;
  private hybridRepairWorker: Promise<void> | null = null;
  private hybridRepairAbortController: AbortController | null = null;
  private hybridRepairGeneration = 0;
  private readonly activeHybridProgressNotices = new Set<HybridIndexProgressNotice>();
  private lastHybridStaleWarnSignature: string | null = null;
  private readonly recentlyVerifiedHybridIndexedRefs = new Map<
    string,
    { generation: number; verifiedAt: number }
  >();
  private hybridFreshnessMaintenanceTask: Promise<void> | null = null;
  private hybridFreshnessMaintenanceQueued = false;
  private inVaultSearchFlushCallback: EventCallback | null = null;
  private lexicalIndexFailureNotice: Notice | null = null;
  private legacyOversizedShardNoticeShown = false;
  private lexicalFailureRetryInFlight = false;
  private lexicalStartupFailureRetryPending = false;
  private lexicalStartupPendingOperations: DocOperation[] = [];
  private lexicalStartupCapturedOperations: DocOperation[] = [];
  private captureLexicalStartupOperations = false;
  private pendingLexicalOperationPersistence: Promise<void> = Promise.resolve();
  private isUnloaded = false;
  private readonly lexicalIndexFailuresByPath = new Map<
    string,
    LexicalIndexFailure
  >();
  private latestLexicalHeapDelta: unknown | null = null;
  private readonly hybridRecoveryCoordinator = new HybridRecoveryCoordinator({
    canRetryPath: (path) => this.canRetryHybridEmbeddingPath(path),
    enqueueRepair: (task) => this.enqueueHybridRepair(task),
    onChanged: () => this.notifyHybridRuntimeStatusChanged(),
    getFailedEmbeddingRetryIntervalMs: () =>
      this.getFailedEmbeddingRetryIntervalMs(),
  });
  private readonly hybridBootstrapCoordinator = new HybridBootstrapCoordinator({
    dataProvider: this.dataProvider,
    hybridEngine: this.hybridEngine,
    shouldForceRefresh: () => this.shouldForceRefresh,
    getRunGeneration: () => this.hybridRepairGeneration,
    throwIfRunCancelled: (runGeneration) =>
      this.throwIfHybridRepairRunCancelled(runGeneration),
    blockRuntimeQueryGate: () => this.blockHybridRuntimeQueryGate(),
    syncRuntimeQueryGate: () => this.syncHybridRuntimeQueryGateFromEngine(),
    repairStoredState: (currFiles) => this.repairHybridStoredState(currFiles),
    restorePersistedRecoveryState: (currFiles, previousIndexedFileRefs) =>
      this.restorePersistedHybridRecoveryState(
        currFiles,
        previousIndexedFileRefs,
      ),
    runPreflight: (
      currFiles,
      docsToAdd,
      docsToDelete,
      previousIndexedFileRefs,
    ) =>
      this.runHybridPreflight(
        currFiles,
        docsToAdd,
        docsToDelete,
        previousIndexedFileRefs,
      ),
    createProgressNotice: (docsToAdd, repairedPaths) =>
      this.createHybridIndexProgressNotice(docsToAdd, repairedPaths),
    runRepairTasks: (
      tasks,
      progressNotice,
      repairedPaths,
      failures,
      runGeneration,
    ) =>
      this.runHybridRepairTasks(
        tasks,
        progressNotice,
        repairedPaths,
        failures,
        runGeneration,
      ),
    enqueuePersistedRecoveryStates: (skipPaths) =>
      this.enqueuePersistedHybridRecoveryStates(skipPaths),
    noticeHybridIndexFailures: (failures) =>
      this.noticeHybridIndexFailures(failures),
    getHybridIndexConcurrency: () => this.getHybridIndexConcurrency(),
  });
  private get hybridEngine() {
    return getInstance(SearchService).hybridEngine;
  }

  private hasIncompleteHybridEmbeddings(): boolean {
    if (!this.hybridEngine.isEnabled()) {
      return false;
    }
    if (this.hybridRecoveryCoordinator.hasFailures()) {
      return true;
    }
    return (
      this.hybridRecoveryCoordinator.getDeferredSummary(
        this.countHybridTrackedFiles(),
      ).deferredCount > 0
    );
  }

  getHybridFailedEmbeddingSummary(): HybridFailedEmbeddingSummary {
    return this.hybridRecoveryCoordinator.getFailureSummary(
      this.countHybridTrackedFiles(),
    );
  }

  async getHybridDeferredEmbeddingSummary(): Promise<HybridDeferredEmbeddingSummary> {
    const totalFiles = this.countHybridTrackedFiles();
    if (!this.hybridEngine.isEnabled()) {
      return {
        deferredCount: 0,
        readyCount: 0,
        nextEligibleAt: null,
        totalFiles,
      };
    }

    return this.hybridRecoveryCoordinator.getDeferredSummary(totalFiles);
  }

  async getHybridFreshnessSummary(): Promise<HybridFreshnessSummary> {
    return this.buildHybridFreshnessSummary(
      await this.collectHybridFreshnessSnapshot(),
    );
  }

  async getHybridFileFreshness(
    path: string,
  ): Promise<HybridFileFreshness> {
    return (
      await this.getHybridFileFreshnessMap([path])
    ).get(path) ?? {
      state: "lexical_only",
      reason: "shadow_missing",
      snapshotGeneration: undefined,
      snapshotSource: "live",
    };
  }

  async getHybridFileFreshnessMap(
    paths: readonly string[],
  ): Promise<Map<string, HybridFileFreshness>> {
    const uniquePaths = Array.from(
      new Set(paths.filter((path) => path.trim().length > 0)),
    );
    const freshnessByPath = new Map<string, HybridFileFreshness>();
    if (uniquePaths.length === 0) {
      return freshnessByPath;
    }

    const indexedRefs = await this.fileSnapshotStore.getHybridIndexedFileRefs(
      uniquePaths,
    );
    const pendingDocOperations = this.docOperationsBuffer.peekReducedBatch();
    const pendingDirtyPaths = new Set(
      pendingDocOperations.dirtyPaths.map((operation) => operation.path),
    );

    for (const path of uniquePaths) {
      freshnessByPath.set(
        path,
        await this.resolveHybridFileFreshness(
          path,
          indexedRefs.get(path),
          pendingDirtyPaths,
        ),
      );
    }

    return freshnessByPath;
  }

  private async collectHybridFreshnessSnapshot(): Promise<HybridFreshnessSnapshot> {
    const trackedFiles = this.getHybridTrackedFiles();
    if (!this.hybridEngine.isEnabled() || trackedFiles.length === 0) {
      return {
        trackedFiles,
        processingPathSet: new Set<string>(),
        stalePathSet: new Set<string>(),
        repairPaths: new Set<string>(),
        repairSamplePaths: [],
      };
    }

    const repairPaths = new Set(this.hybridRecoveryCoordinator.listFailurePaths());
    const deferredPaths = new Set(this.hybridRecoveryCoordinator.listDeferredPaths());
    const pendingDocOperations = this.docOperationsBuffer.peekReducedBatch();
    const processingPaths = new Set<string>([
      ...this.hybridRepairQueue.keys(),
      ...this.hybridRepairInFlightPaths,
      ...this.hybridRepairPendingPersistPaths,
      ...deferredPaths,
      ...repairPaths,
      ...pendingDocOperations.dirtyPaths.map((operation) => operation.path),
    ]);
    const indexedRefs = await this.fileSnapshotStore.getHybridIndexedFileRefs(
      trackedFiles.map((file) => file.path),
    );

    const processingPathSet = new Set<string>();
    const stalePathSet = new Set<string>();
    const repairSamplePaths: string[] = [];
    for (let index = 0; index < trackedFiles.length; index++) {
      const file = trackedFiles[index];
      const path = file.path;
      if (repairPaths.has(path)) {
        appendPathSample(
          repairSamplePaths,
          path,
          HYBRID_FRESHNESS_SAMPLE_LIMIT,
        );
      }
      const indexedRef = indexedRefs.get(path);
      const needsSync =
        !indexedRef ||
        indexedRef.generation === undefined ||
        file.stat.mtime > indexedRef.generation;
      const recentlyVerified = this.recentlyVerifiedHybridIndexedRefs.get(path);
      if (
        !indexedRef &&
        recentlyVerified &&
        recentlyVerified.generation === file.stat.mtime &&
        Date.now() - recentlyVerified.verifiedAt <= 5 * 60_000
      ) {
        logger.warn(
          `hybrid indexed file ref disappeared after successful verification for ${path}: generation=${recentlyVerified.generation}, verifiedAt=${new Date(recentlyVerified.verifiedAt).toISOString()}`,
        );
      }
      if (!needsSync) {
        if (
          recentlyVerified &&
          indexedRef?.generation === recentlyVerified.generation
        ) {
          this.recentlyVerifiedHybridIndexedRefs.delete(path);
        }
        continue;
      }
      if (processingPaths.has(path)) {
        processingPathSet.add(path);
        continue;
      }
      stalePathSet.add(path);
    }

    return {
      trackedFiles,
      processingPathSet,
      stalePathSet,
      repairPaths,
      repairSamplePaths,
    };
  }

  private buildHybridFreshnessSummary(
    snapshot: HybridFreshnessSnapshot,
  ): HybridFreshnessSummary {
    const processingPaths = Array.from(snapshot.processingPathSet);
    const stalePaths = Array.from(snapshot.stalePathSet);
    return {
      processingFileCount: snapshot.processingPathSet.size,
      staleFileCount: snapshot.stalePathSet.size,
      repairFileCount: snapshot.repairPaths.size,
      totalTrackedFiles: snapshot.trackedFiles.length,
      processingSamplePaths: processingPaths.slice(
        0,
        HYBRID_FRESHNESS_SAMPLE_LIMIT,
      ),
      staleSamplePaths: stalePaths.slice(0, HYBRID_FRESHNESS_SAMPLE_LIMIT),
      repairSamplePaths: snapshot.repairSamplePaths,
      updatedAt: Date.now(),
    };
  }

  private async resolveHybridFileFreshness(
    path: string,
    indexedRef: HybridIndexedFileRef | undefined,
    pendingDirtyPaths: ReadonlySet<string>,
  ): Promise<HybridFileFreshness> {
    if (
      !this.hybridEngine.isEnabled() ||
      !this.hybridEngine.shouldIndexPath(path)
    ) {
      return {
        state: "lexical_only",
        reason: "none",
        snapshotGeneration: undefined,
        snapshotSource: "live",
      };
    }

    const file = this.dataProvider.getFileByPath(path);
    const indexedGeneration = indexedRef?.generation;
    const needsSync =
      !file ||
      indexedGeneration === undefined ||
      file.stat.mtime > indexedGeneration;

    if (!needsSync) {
      return {
        state: "fresh",
        reason: "none",
        snapshotGeneration: indexedGeneration,
        snapshotSource: "live",
      };
    }

    const availability = await this.fileSnapshotStore.inspectIndexedTextAvailability(
      path,
      indexedGeneration,
    );
    const recoveryEntry = this.hybridRecoveryCoordinator.getEntry(path);
    const isDeferred = recoveryEntry?.recoveryKind === "deferred_embedding";
    const isFailure = recoveryEntry?.recoveryKind === "failure";
    const hasShadowSnapshot =
      availability.shadowGeneration !== undefined &&
      availability.shadowGenerationMatch;
    const isProcessing = this.isHybridPathProcessing(path, pendingDirtyPaths);

    if (
      file &&
      indexedGeneration !== undefined &&
      file.stat.mtime > indexedGeneration &&
      hasShadowSnapshot &&
      !isFailure &&
      (isProcessing || isDeferred)
    ) {
      return {
        state: "stale_grace",
        reason:
          isDeferred &&
          recoveryEntry?.nextRetryAt !== null &&
          recoveryEntry?.nextRetryAt !== undefined &&
          recoveryEntry.nextRetryAt > Date.now()
            ? "embedding_wait_interval"
            : "embedding_updating",
        snapshotGeneration: indexedGeneration,
        snapshotSource: "shadow",
      };
    }

    return {
      state: "lexical_only",
      reason: isFailure ? "embedding_failed" : "shadow_missing",
      snapshotGeneration: indexedGeneration,
      snapshotSource: "live",
    };
  }

  private isHybridPathProcessing(
    path: string,
    pendingDirtyPaths: ReadonlySet<string>,
  ): boolean {
    return (
      this.hybridRepairQueue.has(path) ||
      this.hybridRepairInFlightPaths.has(path) ||
      this.hybridRepairPendingPersistPaths.has(path) ||
      pendingDirtyPaths.has(path)
    );
  }

  private warnOnHybridStaleFiles(
    staleFileCount: number,
    staleSamplePaths: readonly string[],
  ): void {
    if (staleFileCount === 0) {
      this.lastHybridStaleWarnSignature = null;
      return;
    }

    const signature = `${staleFileCount}:${staleSamplePaths.join("|")}`;
    if (signature === this.lastHybridStaleWarnSignature) {
      return;
    }
    this.lastHybridStaleWarnSignature = signature;
    logger.warn("hybrid freshness detected stale files outside repair flow:", {
      staleFileCount,
      staleSamplePaths: [...staleSamplePaths],
    });
  }

  async flushPendingDocOperations(): Promise<void> {
    if (this.isUnloaded) {
      return;
    }
    await getInstance(FileWatcher).flushPendingModifications();
    await this.docOperationsBuffer.forceFlush();
  }

  private async maintainHybridFreshness(): Promise<void> {
    if (this.isUnloaded) {
      return;
    }
    if (this.hybridFreshnessMaintenanceTask) {
      this.hybridFreshnessMaintenanceQueued = true;
      await this.hybridFreshnessMaintenanceTask;
      return;
    }

    do {
      this.hybridFreshnessMaintenanceQueued = false;
      const task = this.runHybridFreshnessMaintenance();
      this.hybridFreshnessMaintenanceTask = task;
      try {
        await task;
      } finally {
        this.hybridFreshnessMaintenanceTask = null;
      }
    } while (this.hybridFreshnessMaintenanceQueued && !this.isUnloaded);
  }

  private async runHybridFreshnessMaintenance(): Promise<void> {
    const snapshot = await this.collectHybridFreshnessSnapshot();
    const stalePaths = Array.from(snapshot.stalePathSet);
    const staleSamplePaths = stalePaths.slice(0, HYBRID_FRESHNESS_SAMPLE_LIMIT);
    this.warnOnHybridStaleFiles(stalePaths.length, staleSamplePaths);
    if (stalePaths.length === 0) {
      return;
    }
    this.reconcileHybridStalePaths(stalePaths, snapshot.trackedFiles);
  }

  private reconcileHybridStalePaths(
    stalePaths: readonly string[],
    trackedFiles: readonly TFile[],
  ): string[] {
    if (stalePaths.length === 0) {
      return [];
    }
    const trackedFilesByPath = new Map(
      trackedFiles.map((file) => [file.path, file] as const),
    );
    const enqueuedPaths: string[] = [];
    for (const path of stalePaths) {
      const file = trackedFilesByPath.get(path);
      if (!file) {
        continue;
      }
      this.enqueueHybridRepair({
        path,
        mode: "incremental",
        reason: "freshness-reconcile-stale",
        sourceGeneration: file.stat.mtime,
        notifyRuntimeStatusChanged: false,
      });
      enqueuedPaths.push(path);
    }
    if (enqueuedPaths.length > 0) {
      this.notifyHybridRuntimeStatusChanged();
    }
    return enqueuedPaths;
  }

  async getHybridHealthSummary(): Promise<HybridHealthSummary> {
    const summaries = await collectHybridStoredPathSummaries({
      database: this.database,
      batchSize: DataManager.HYBRID_TABLE_SCAN_BATCH_SIZE,
    });
    const freshnessSummary = await this.getHybridFreshnessSummary();
    const failedEmbeddingSummary = this.getHybridFailedEmbeddingSummary();
    const deferredEmbeddingSummary = await this.getHybridDeferredEmbeddingSummary();
    const trackedPaths = new Set(
      this.getHybridTrackedFiles().map((file) => file.path),
    );
    const currentPrecision =
      this.setting.hybrid.vectorCompression === "float16" ? "float16" : "int8";

    let indexedFileRefCount = 0;
    let readyFileCount = 0;
    let lexicalOnlyFileCount = 0;
    let unstableFileCount = 0;
    let currentAlignedSnapshotCount = 0;
    let shadowAlignedSnapshotCount = 0;
    let shadowMismatchCount = 0;
    const shadowMismatchSamplePaths: string[] = [];

    for (const [path, summary] of summaries) {
      const { consistency } = buildHybridStoredPathInspection({
        summary,
        existsInVault: trackedPaths.has(path),
        currentPrecision,
      });
      const healthBlockingReasons = consistency.reuseBlockedReasons.filter(
        (reason) =>
          reason !== "snapshot_generation_mismatch" &&
          reason !== "vector_generation_mismatch",
      );

      if (summary.indexedFileRef) {
        indexedFileRefCount += 1;
      }

      if (healthBlockingReasons.length === 0) {
        if (consistency.indexedFileState === "ready") {
          readyFileCount += 1;
        } else if (consistency.indexedFileState === "lexical_only") {
          lexicalOnlyFileCount += 1;
        } else if (
          consistency.indexedFileState === "pending" ||
          consistency.indexedFileState === "failed"
        ) {
          unstableFileCount += 1;
        }
      } else if (hasStoredHybridPathData(summary)) {
        unstableFileCount += 1;
      }

      const indexedGeneration = summary.indexedFileRef?.generation;
      if (indexedGeneration !== undefined) {
        if (summary.currentSnapshotGeneration === indexedGeneration) {
          currentAlignedSnapshotCount += 1;
        } else if (summary.shadowSnapshotGeneration === indexedGeneration) {
          shadowAlignedSnapshotCount += 1;
        }
      }

      if (
        summary.shadowSnapshotGeneration !== undefined &&
        indexedGeneration !== undefined &&
        summary.shadowSnapshotGeneration !== indexedGeneration
      ) {
        shadowMismatchCount += 1;
        appendPathSample(
          shadowMismatchSamplePaths,
          path,
          HYBRID_HEALTH_SAMPLE_LIMIT,
        );
      }
    }

    const state = resolveHybridHealthSummaryState({
      enabled: this.hybridEngine.isEnabled(),
      trackedFileCount: freshnessSummary.totalTrackedFiles,
      storedPathCount: summaries.size,
      indexedFileRefCount,
      readyFileCount,
      lexicalOnlyFileCount,
      unstableFileCount,
      processingFileCount: freshnessSummary.processingFileCount,
      staleFileCount: freshnessSummary.staleFileCount,
      repairFileCount: freshnessSummary.repairFileCount,
      shadowAlignedSnapshotCount,
      shadowMismatchCount,
    });

    return {
      state,
      trackedFileCount: freshnessSummary.totalTrackedFiles,
      storedPathCount: summaries.size,
      indexedFileRefCount,
      readyFileCount,
      lexicalOnlyFileCount,
      unstableFileCount,
      processingFileCount: freshnessSummary.processingFileCount,
      staleFileCount: freshnessSummary.staleFileCount,
      repairFileCount: freshnessSummary.repairFileCount,
      processingSamplePaths: freshnessSummary.processingSamplePaths,
      staleSamplePaths: freshnessSummary.staleSamplePaths,
      repairSamplePaths: freshnessSummary.repairSamplePaths,
      currentAlignedSnapshotCount,
      shadowAlignedSnapshotCount,
      shadowMismatchCount,
      shadowMismatchSamplePaths,
      failedEmbeddingCount: failedEmbeddingSummary.failedCount,
      deferredEmbeddingCount: deferredEmbeddingSummary.deferredCount,
      updatedAt: Date.now(),
    };
  }

  private countHybridTrackedFiles(): number {
    return this.getHybridTrackedFiles().length;
  }

  private getHybridTrackedFiles(): TFile[] {
    if (!this.hybridEngine.isEnabled()) {
      return [];
    }
    return this.plugin.app.vault
      .getFiles()
      .filter(
        (file) =>
          this.dataProvider.isIndexable(file) &&
          this.hybridEngine.shouldIndexPath(file.path),
      );
  }

  private resetLexicalSnapshotTracking(): void {
    this.lexicalSnapshotCoordinator.reset();
  }

  private async hasLexicalSnapshotDirtyMarker(): Promise<boolean> {
    return await this.lexicalSnapshotCoordinator.hasPersistedDirtyMarker();
  }

  private async markLexicalSnapshotDirty(
    paths: readonly string[] = [],
  ): Promise<void> {
    if (!this.lexicalEngine.supportsPersistentFileIndex()) {
      await this.database.clearLexicalQueryEvidenceReadyMarker();
    }
    await this.lexicalSnapshotCoordinator.markDirty(paths);
  }

  private async invalidateLexicalQueryEvidenceReadyMarker(): Promise<void> {
    await this.database.clearLexicalQueryEvidenceReadyMarker();
  }

  private clearLexicalSnapshotFlushTimer(): void {
    this.lexicalSnapshotCoordinator.dispose();
  }

  private async flushLexicalSnapshotIfDirty(force = false): Promise<void> {
    await this.lexicalSnapshotCoordinator.flushIfDirty(force);
  }

  private async restorePersistedHybridRecoveryState(
    currFiles: ReadonlyMap<string, TFile>,
    previousIndexedFileRefs: ReadonlyMap<string, HybridIndexedFileRef>,
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.restorePersistedState({
      currFiles,
      previousIndexedFileRefs,
    });
  }

  async retryFailedEmbeddingsOnConfigChange(
    reason = "config-changed",
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.retryFailuresOnConfigChange(reason);
  }

  async retryAllPendingHybridEmbeddingsNow(
    reason = "manual-retry-now",
  ): Promise<number> {
    const enqueued = await this.hybridRecoveryCoordinator.retryAllNow(reason);
    this.scheduleHybridRepairFlush();
    this.notifyHybridRuntimeStatusChanged();
    return enqueued;
  }

  refreshFailedEmbeddingRetrySchedule(): void {
    this.hybridRecoveryCoordinator.refreshRetrySchedule();
  }
  private docOperationsHandler = async (
    batch: FlushedDocOperationBatch,
  ) => {
    if (this.isUnloaded) {
      return;
    }
    await this.pendingLexicalOperationPersistence;
    const { rawOperations, reducedBatch: operations } = batch;
    const consumedStalePaths = new Set<string>();
    // Apply surviving dirty paths first so rename fast-paths can reuse old-path data
    // before the stale cleanup pass removes it.
    for (const op of operations.dirtyPaths) {
      if (op.renameFromPath) {
        await this.handleMoveOperation(
          op.renameFromPath,
          op.path,
          op.requiresReindex,
          op.sourceGeneration,
        );
        consumedStalePaths.add(op.renameFromPath);
        continue;
      }

      await this.handleUpsertOperation(op.path, op.sourceGeneration);
    }

    for (const op of operations.stalePaths) {
      if (consumedStalePaths.has(op.path)) {
        continue;
      }
      await this.handleDeleteOperation(op.path);
    }

    await this.maintainHybridFreshness();
    const persistedOperationIds = rawOperations.map((operation) => operation.id);
    await this.deletePersistedPendingLexicalDocOperations(persistedOperationIds);
    await this.deletePersistedLexicalMutationJournalEntries(persistedOperationIds);
  };

  private docOperationsBuffer = new DocOperationBuffer(
    this.docOperationsHandler,
    3,
  );

  @monitorDecorator
  async initAsync(options: DataManagerInitOptions = {}) {
    await this.queueIndexRefresh(() => this.initializeIndexes(options));
  }

  private async initializeIndexes(options: DataManagerInitOptions) {
    this.isUnloaded = false;
    this.lexicalStartupFailureRetryPending = false;
    this.lexicalStartupPendingOperations = [];
    this.lexicalStartupCapturedOperations = [];
    this.captureLexicalStartupOperations = true;
    this.clearHybridFailedEmbeddingState();
    this.resetLexicalSnapshotTracking();
    this.fileSnapshotStore.resetRuntimeState();
    this.lexicalIndexedFileRefsLoaded = false;
    this.lexicalIndexedFileRefsByPath.clear();
    this.lexicalStartupFingerprintDriftPaths.clear();
    this.setHybridRuntimeQueryGate("blocked");
    this.beginSearchBootstrapRun();
    getInstance(FileWatcher).start();
    try {
      const bootstrapSummary = await this.runSearchBootstrapPipeline();
      this.kickOffSearchBootstrapCommit();
      if (!options.suppressCompletionNotice) {
        this.noticeSearchBootstrapCompletion(bootstrapSummary);
      }
    } catch (error) {
      this.releaseCapturedLexicalOperationsToRuntimeBuffer();
      this.setLexicalBootstrapState("failed");
      if (this.hybridEngine.isEnabled()) {
        this.setHybridBootstrapState("failed");
      }
      this.failSearchBootstrapRun();
      throw error;
    }
  }

  onunload() {
    this.isUnloaded = true;
    this.lexicalEngine.cancelPendingMaintenance?.();
    getInstance(FileWatcher).stop();
    this.removeInVaultSearchFlushListener();
    this.docOperationsBuffer.dispose();
    this.clearLexicalSnapshotFlushTimer();
    this.clearHybridRepairScheduler();
    this.hybridFreshnessMaintenanceTask = null;
    this.hybridFreshnessMaintenanceQueued = false;
    this.lastHybridStaleWarnSignature = null;
    this.clearHybridFailedEmbeddingState();
    this.hideLexicalIndexFailureNotice();
    this.lexicalIndexFailuresByPath.clear();
    this.lexicalStartupFailureRetryPending = false;
    this.lexicalStartupPendingOperations = [];
    this.lexicalStartupCapturedOperations = [];
    this.captureLexicalStartupOperations = false;
    this.searchBootstrapCommitTask = null;
    this.setLexicalBootstrapState("blocked");
    this.setHybridBootstrapState("blocked");
  }

  receiveDocOperation(operation: DocOperation) {
    if (this.isUnloaded) {
      return;
    }
    if (this.captureLexicalStartupOperations) {
      this.lexicalStartupCapturedOperations.push(operation);
    } else {
      this.docOperationsBuffer.add(operation);
    }
    const persistence = Promise.all([
      this.persistPendingLexicalDocOperation(operation),
      this.persistLexicalMutationJournalEntry(operation),
    ]).then(() => undefined);
    this.pendingLexicalOperationPersistence = Promise.all([
      this.pendingLexicalOperationPersistence,
      persistence,
    ]).then(() => undefined);
  }

  private finishLexicalStartupOperationCapture(): DocOperation[] {
    this.captureLexicalStartupOperations = false;
    const operations = this.lexicalStartupCapturedOperations;
    this.lexicalStartupCapturedOperations = [];
    return operations;
  }

  private releaseCapturedLexicalOperationsToRuntimeBuffer(): void {
    for (const operation of this.finishLexicalStartupOperationCapture()) {
      this.docOperationsBuffer.add(operation);
    }
  }

  private mergeLexicalStartupOperations(
    operations: readonly DocOperation[],
  ): DocOperation[] {
    const operationById = new Map<string, DocOperation>();
    for (const operation of operations) {
      operationById.set(operation.id, operation);
    }
    return [...operationById.values()];
  }

  private async runSearchBootstrapPipeline(): Promise<SearchBootstrapCompletionSummary> {
    const openReport = await this.database.openAndConsumeSchemaUpgradeReport();
    if (openReport.recovery) {
      this.notifyDatabaseOpenRecovery(openReport.recovery);
    }
    const databaseUpgradeDetected = openReport.schemaUpgradeDetected;
    if (databaseUpgradeDetected) {
      await this.database.clearLexicalQueryEvidenceReadyMarker();
    }
    this.setLexicalBootstrapState("restoring");
    this.markSearchBootstrapPhaseStarted("lexical", "restore");
    const lexicalPlan = await this.prepareLexicalBootstrapPlan();
    this.markSearchBootstrapPhaseCompleted("lexical", "restore");

    if (!this.hybridEngine.isEnabled()) {
      this.setHybridBootstrapState("blocked");
    } else {
      this.setHybridBootstrapState("restoring");
      this.markSearchBootstrapPhaseStarted("hybrid", "restore");
    }
    const hybridPlan = await this.prepareHybridBootstrapPlan();
    if (hybridPlan) {
      this.markSearchBootstrapPhaseCompleted("hybrid", "restore");
    }

    this.setLexicalBootstrapState("healing");
    const heapBeforeLexicalRefresh = isDevEnvironment
      ? await this.sampleDevJsHeapUsage()
      : null;
    this.latestLexicalHeapDelta = null;
    this.markSearchBootstrapPhaseStarted("lexical", "heal");
    await this.healLexicalBootstrapPlan(lexicalPlan);
    this.markSearchBootstrapPhaseCompleted("lexical", "heal");

    if (!hybridPlan) {
      return {
        databaseUpgradeDetected,
        lexicalRebuilt: lexicalPlan.needsFullReindex,
        hybridWorked: false,
        hybridFailed: false,
      };
    }

    let hybridSummary: HybridBootstrapSummary | null = null;
    let hybridFailed = false;
    this.setHybridBootstrapState("healing");
    this.markSearchBootstrapPhaseStarted("hybrid", "heal");
    try {
      hybridSummary = await this.healHybridBootstrapPlan(hybridPlan);
      await this.maintainHybridFreshness();
    } catch (e) {
      logger.warn("hybrid engine init failed:", e);
      hybridFailed = true;
      this.setHybridBootstrapState("failed");
      new MyNotice(t("hybridNotice.indexFallbackToLexical"), 7000);
    }
    if (this.hybridBootstrapState === "healing") {
      this.markSearchBootstrapPhaseCompleted("hybrid", "heal");
      this.setHybridBootstrapState("searchable");
    }

    return {
      databaseUpgradeDetected,
      lexicalRebuilt: lexicalPlan.needsFullReindex,
      hybridWorked: this.didHybridBootstrapDoWork(hybridPlan),
      hybridFailed:
        hybridFailed ||
        (hybridSummary?.failedFiles ?? 0) > 0 ||
        (hybridSummary?.fallbackNoticeKey ?? null) !== null,
    };
  }

  private queueIndexRefresh(task: () => Promise<void>): Promise<void> {
    const next = this.indexRefreshQueue.then(async () => {
      await this.searchBootstrapCommitTask;
      if (!this.isUnloaded) {
        await task();
      }
    });
    this.indexRefreshQueue = next.catch(() => undefined);
    return next;
  }

  private async runIndexRefresh(
    refresh: () => Promise<void>,
    options: { rebuildHybrid?: boolean } = {},
  ): Promise<void> {
    this.captureLexicalStartupOperations = true;
    this.refreshingIndexes = true;
    try {
      await this.docOperationsBuffer.forceFlush();
      if (options.rebuildHybrid) {
        this.cancelActiveHybridRepairs("force-refresh");
      }
      await this.hybridRepairWorker?.catch((error) => {
        logger.warn("Previous Hybrid repair failed:", error);
      });
      await this.lexicalSnapshotCoordinator.pauseAutomaticFlush().catch((error) => {
        logger.warn("Previous Lexical snapshot write failed:", error);
      });
      await refresh();
      while (!this.isUnloaded) {
        await getInstance(FileWatcher).flushPendingModifications();
        const operations = this.lexicalStartupCapturedOperations.slice();
        if (operations.length === 0) {
          break;
        }
        await this.docOperationsHandler({
          rawOperations: operations,
          reducedBatch: reduceDocOperations(operations),
        });
        this.lexicalStartupCapturedOperations.splice(0, operations.length);
        await this.persistLexicalSearchSnapshotIfAvailable();
        if (options.rebuildHybrid) {
          await this.flushHybridRepairQueue(true);
        }
      }
    } finally {
      this.releaseCapturedLexicalOperationsToRuntimeBuffer();
      this.refreshingIndexes = false;
      if (!this.isUnloaded) {
        this.lexicalSnapshotCoordinator.resumeAutomaticFlush();
        this.scheduleHybridRepairFlush();
      }
    }
  }

  refreshAllAsync(): Promise<void> {
    if (!this.fullRebuildTask) {
      this.fullRebuildTask = this.queueLexicalRebuild(true).finally(() => {
        this.fullRebuildTask = null;
      });
    }
    return this.fullRebuildTask;
  }

  refreshLexicalStateAsync(): Promise<void> {
    return this.queueLexicalRebuild(false);
  }

  private queueLexicalRebuild(includeHybrid: boolean): Promise<void> {
    return this.queueIndexRefresh(async () => {
      const rebuildHybrid = includeHybrid && this.hybridEngine.isEnabled();
      let hybridComplete = true;
      this.setLexicalBootstrapState("healing");
      try {
        await this.runIndexRefresh(async () => {
          if (rebuildHybrid) {
            this.clearHybridFailedEmbeddingState();
            this.setHybridRuntimeQueryGate("blocked");
          }
          await this.pendingLexicalOperationPersistence;
          await this.database.resetPersistentSearchIndexes(rebuildHybrid);
          // Events captured before the reset may have lost their durable rows.
          for (const operation of this.lexicalStartupCapturedOperations.slice()) {
            await this.persistPendingLexicalDocOperation(operation, true);
          }
          this.resetLexicalSnapshotTracking();
          this.lexicalIndexedFileRefsLoaded = false;
          this.lexicalIndexedFileRefsByPath.clear();
          this.lexicalIndexFailuresByPath.clear();
          this.hideLexicalIndexFailureNotice();
          this.fileSnapshotStore.resetRuntimeState();
          await this.reindexLexicalEngineWithCurrFiles({
            readFresh: true,
            pruneSharedFiles: rebuildHybrid,
          });
          await this.persistLexicalSearchSnapshotIfAvailable();
          if (rebuildHybrid) {
            hybridComplete = await this.rebuildHybridForFullRefresh();
          }
        }, { rebuildHybrid });
        this.setLexicalBootstrapState("searchable");
        if (
          hybridComplete &&
          this.lexicalIndexFailuresByPath.size === 0 &&
          (!rebuildHybrid || !this.hybridRecoveryCoordinator.hasFailures())
        ) {
          new MyNotice(t("Indexing finished"), 5000);
        }
      } catch (error) {
        this.setLexicalBootstrapState("failed");
        await this.invalidateLexicalQueryEvidenceReadyMarker().catch((markerError) => {
          logger.warn("Failed to invalidate Lexical snapshot after rebuild:", markerError);
        });
        this.noticeIndexRefreshFailure(error);
      }
    });
  }

  async refreshLexicalFileSetAsync(): Promise<void> {
    await this.queueIndexRefresh(async () => {
      try {
        await this.runIndexRefresh(async () => {
          await this.ensureLexicalIndexedFileRefsLoaded();
          const currentFiles = this.dataProvider.allFilesToBeIndexed();
          const currentPaths = new Set(currentFiles.map((file) => file.path));
          const deletePaths = [...this.lexicalIndexedFileRefsByPath.keys()]
            .filter((path) => !currentPaths.has(path));
          const changedFiles = currentFiles.filter((file) => {
            const ref = this.lexicalIndexedFileRefsByPath.get(file.path);
            return ref == null || this.hasIndexedFileRefChanged(file, ref);
          });
          const prepared = await this.prepareLexicalDocuments(changedFiles);
          if (deletePaths.length === 0 && prepared.documents.length === 0) {
            this.addLexicalIndexFailures(prepared.failures);
            return;
          }
          const applied = await this.applyPersistentLexicalRecoveryChanges(
            deletePaths,
            prepared.indexedFiles,
            prepared.documents,
          );
          if (!applied) {
            await this.deleteDocuments(deletePaths);
            await this.addPreparedLexicalDocuments(prepared.indexedFiles, prepared);
          }
          if (deletePaths.length > 0) {
            await this.database.db.lexicalIndexedMetadata.bulkDelete(deletePaths);
            await this.deleteLexicalIndexedFileRefs(deletePaths);
          }
          this.clearLexicalIndexFailures(deletePaths);
          await this.commitIndexedLexicalFiles(prepared.indexedFiles);
          this.clearLexicalIndexFailures(prepared.documents.map((document) => document.path));
          this.addLexicalIndexFailures(prepared.failures);
          await this.markLexicalSnapshotDirty(deletePaths);
          await this.persistLexicalSearchSnapshotIfAvailable();
        });
      } catch (error) {
        this.noticeIndexRefreshFailure(error);
      }
    });
  }

  private async rebuildHybridForFullRefresh(): Promise<boolean> {
    this.shouldForceRefresh = true;
    this.setHybridBootstrapState("healing");
    try {
      const result = await this.initHybridEngine();
      await this.hybridEngine.persistIndicesForBatch();
      await this.maintainHybridFreshness();
      this.setHybridBootstrapState("searchable");
      return result != null && result.failedFiles === 0 && !result.fallbackNoticeKey;
    } catch (error) {
      this.setHybridBootstrapState("failed");
      this.setHybridRuntimeQueryGate("blocked");
      this.noticeIndexRefreshFailure(error);
      new MyNotice(t("hybridNotice.indexFallbackToLexical"), 7000);
      return false;
    } finally {
      this.shouldForceRefresh = false;
    }
  }

  private noticeIndexRefreshFailure(error: unknown): void {
    logger.warn("Search index refresh failed:", error);
    new MyNotice(t("searchNotice.indexRefreshFailed"), 7000);
  }

  async refreshHybridStateAsync(options: HybridRefreshOptions = {}) {
    await this.queueIndexRefresh(async () => {
      try {
        await this.runIndexRefresh(
          () => this.refreshHybridState(options),
          { rebuildHybrid: options.forceRefresh },
        );
      } catch (error) {
        this.noticeIndexRefreshFailure(error);
      }
    });
  }

  private async refreshHybridState(options: HybridRefreshOptions): Promise<void> {
    if (!options.syncFileSetWithoutEmbedding || options.forceRefresh) {
      this.clearHybridFailedEmbeddingState();
    }
    this.setHybridRuntimeQueryGate("blocked");
    const previousForceRefresh = this.shouldForceRefresh;
    let refreshResult: HybridRefreshResult | null = null;
    try {
      if (options.forceRefresh) {
        this.shouldForceRefresh = true;
        refreshResult = await this.initHybridEngine().catch((e) => {
          if (this.isHybridAbortError(e)) {
            logger.debug("hybrid engine init cancelled by force refresh");
            return null;
          }
          logger.warn("hybrid engine init failed:", e);
          new MyNotice(t("hybridNotice.indexFallbackToLexical"), 7000);
          return null;
        });
      } else if (options.syncFileSetWithoutEmbedding) {
        refreshResult = await this.refreshHybridStateLocally({
          syncFileSetWithoutEmbedding:
            options.syncFileSetWithoutEmbedding ?? false,
        });
      } else {
        refreshResult = await this.initHybridEngine().catch((e) => {
          if (this.isHybridAbortError(e)) {
            logger.debug("hybrid engine init cancelled");
            return null;
          }
          logger.warn("hybrid engine init failed:", e);
          new MyNotice(t("hybridNotice.indexFallbackToLexical"), 7000);
          return null;
        });
      }

      if (
        refreshResult?.hadWork &&
        refreshResult.failedFiles === 0 &&
        !refreshResult.fallbackNoticeKey
      ) {
        new MyNotice(t("searchNotice.hybridIndexFinished"), 5000);
      }
      if (refreshResult !== null) {
        await this.maintainHybridFreshness();
      }
    } finally {
      this.shouldForceRefresh = previousForceRefresh;
      this.notifyHybridRuntimeStatusChanged();
    }
  }

  private async refreshHybridStateLocally(options: {
    syncFileSetWithoutEmbedding: boolean;
  }): Promise<HybridRefreshResult> {
    if (!this.hybridEngine.isEnabled()) {
      this.blockHybridRuntimeQueryGate();
      return { hadWork: false, failedFiles: 0, fallbackNoticeKey: null };
    }

    await this.hybridEngine.load();
    const failures: HybridIndexFailure[] = [];
    let hadWork = false;

    if (options.syncFileSetWithoutEmbedding) {
      const currFiles = new Map<string, TFile>(
        this.dataProvider
          .allFilesToBeIndexed()
          .filter((file) => this.hybridEngine.shouldIndexPath(file.path))
          .map((file) => [file.path, file]),
      );
      const registryPathByDocRef = new Map(
        (await this.database.listDocRegistryEntries()).map((row) => [row.docRef, row.path] as const),
      );
      const previousIndexedFileRefs = new Map<string, HybridIndexedFileRef>(
        (await this.fileSnapshotStore.listHybridIndexedFileRefs())
          .map((ref) => {
            const path = registryPathByDocRef.get(ref.docRef);
            return path == null ? null : [path, ref] as const;
          })
          .filter((entry): entry is readonly [string, HybridIndexedFileRef] => entry != null),
      );
      const { docsToAdd, docsToDelete } = planIndexedFileSetChanges({
        currFiles,
        previousIndexedFileRefs,
      });

      hadWork = docsToAdd.length > 0 || docsToDelete.length > 0;
      logger.trace(
        `hybrid local refresh docs to delete: ${docsToDelete.length}`,
      );
      logger.trace(`hybrid local refresh docs to add: ${docsToAdd.length}`);

      for (const path of docsToDelete) {
        this.cancelHybridRepair(path);
        await this.clearFailedHybridEmbedding(path);
        await this.hybridEngine
          .deleteFile(path, {
            persistIndices: false,
            preserveDocRegistry: this.dataProvider.isIndexable(path),
          })
          .catch((error) =>
            logger.warn(
              `hybrid local refresh delete failed for ${path}:`,
              error,
            ),
          );
      }

      for (const file of docsToAdd) {
        this.cancelHybridRepair(file.path);
        await this.clearFailedHybridEmbedding(file.path);
        const failure = await this.indexHybridFileStructureOnly(file);
        if (failure) {
          failures.push(failure);
        }
      }

      await this.hybridEngine.persistIndicesForBatch();
    }

    if (failures.length > 0) {
      this.noticeHybridIndexFailures(failures);
    }
    this.syncHybridRuntimeQueryGateFromEngine();
    return { hadWork, failedFiles: failures.length, fallbackNoticeKey: null };
  }

  private didHybridBootstrapDoWork(plan: HybridBootstrapPlan | null): boolean {
    if (!plan) {
      return false;
    }
    return (
      plan.docsToAdd.length > 0 ||
      plan.docsToDelete.length > 0 ||
      plan.docsToMove.length > 0 ||
      plan.repairReport.repairedPaths.length > 0
    );
  }

  private noticeSearchBootstrapCompletion(
    summary: SearchBootstrapCompletionSummary,
  ): void {
    const noticeKey = this.buildSearchBootstrapCompletionNoticeKey(summary);
    if (!noticeKey) {
      return;
    }
    new MyNotice(t(noticeKey), 5000);
  }

  private buildSearchBootstrapCompletionNoticeKey(
    summary: SearchBootstrapCompletionSummary,
  ): LocaleKey | null {
    if (!summary.lexicalRebuilt && !summary.hybridWorked) {
      return null;
    }
    if (summary.hybridFailed) {
      return null;
    }
    if (summary.databaseUpgradeDetected) {
      return summary.hybridWorked
        ? "searchNotice.databaseUpgradeFinishedHybridReady"
        : "searchNotice.databaseUpgradeFinished";
    }
    if (summary.lexicalRebuilt && summary.hybridWorked) {
      return "searchNotice.bootstrapFinishedHybridReady";
    }
    if (summary.hybridWorked) {
      return "searchNotice.hybridIndexFinished";
    }
    return "Indexing finished";
  }

  private async addDocuments(
    files: TAbstractFile[],
  ): Promise<LexicalAddDocumentsResult> {
    const result = await this.prepareLexicalDocuments(files);
    if (result.documents.length > 0) {
      await this.lexicalEngine.addDocuments(
        await this.attachLexicalDocRefs(result.documents),
      );
    }
    return {
      indexedFiles: result.indexedFiles,
      failures: result.failures,
    };
  }

  private async prepareLexicalDocuments(
    files: readonly TAbstractFile[],
    readFresh = false,
  ): Promise<PreparedLexicalDocumentsResult> {
    if (files.length === 0) {
      return {
        documents: [],
        indexedFiles: [],
        failures: [],
      };
    }

    const tFiles: TFile[] = [];
    for (const f of files) {
      if (f instanceof TFile) tFiles.push(f);
    }
    const { documents, indexedFiles, failures } =
      await this.dataProvider.generateAllIndexedDocuments(
        tFiles.filter((f) => this.dataProvider.isIndexable(f)),
        readFresh,
      );
    return {
      documents,
      indexedFiles,
      failures,
    };
  }

  private async applyPersistentLexicalRecoveryChanges(
    deletePaths: readonly string[],
    files: readonly TAbstractFile[],
    preparedDocuments?: readonly IndexedDocument[],
    preparedFailures: readonly LexicalIndexFailure[] = [],
  ): Promise<LexicalAddDocumentsResult | null> {
    const lexicalRecoveryTarget = (
      this.lexicalEngine as unknown as {
        applyPersistentRecoveryChanges?: (changes: {
          deletePaths: string[];
          upsertDocuments: IndexedDocument[];
        }) => Promise<boolean>;
      }
    ) ?? null;
    const applyPersistentRecoveryChanges =
      lexicalRecoveryTarget?.applyPersistentRecoveryChanges;
    if (!applyPersistentRecoveryChanges) {
      return null;
    }
    const tFiles = files.filter((file): file is TFile => file instanceof TFile);
    const indexedFiles = tFiles.filter(
      (file) => this.dataProvider.isIndexable?.(file) ?? true,
    );
    let documents: readonly IndexedDocument[];
    let failures: LexicalIndexFailure[];
    if (preparedDocuments != null) {
      documents = preparedDocuments;
      failures = [...preparedFailures];
    } else {
      const generateAllIndexedDocuments =
        this.dataProvider.generateAllIndexedDocuments?.bind(this.dataProvider);
      if (!generateAllIndexedDocuments) {
        return null;
      }
      const result = await generateAllIndexedDocuments(indexedFiles);
      documents = result.documents;
      failures = [...result.failures];
    }
    const applied = await applyPersistentRecoveryChanges.call(lexicalRecoveryTarget, {
      deletePaths: [...deletePaths],
      upsertDocuments: await this.attachLexicalDocRefs(documents),
    });
    if (!applied) {
      return null;
    }
    return {
      indexedFiles,
      failures,
    };
  }

  private async deleteDocuments(paths: string[]) {
    if (paths.length > 0) {
      // A path can stop being indexable after a settings change. Deletion must
      // still remove stale documents written under the previous configuration.
      this.lexicalEngine.deleteDocuments(paths);
    }
  }

  private async commitLexicalFileState(
    file: TFile,
    generation = file.stat.mtime,
  ): Promise<boolean> {
    const { documents, failures } =
      await this.dataProvider.generateAllIndexedDocuments([file]);
    if (failures.length > 0 || documents.length === 0) {
      if (failures.length > 0) {
        this.addLexicalIndexFailures(failures);
      }
      return false;
    }
    const plainText = await this.primeCurrentFileText(file, generation);
    const metadata = this.dataProvider.getIndexedDocumentMetadata(file);
    const docRegistryEntry = await this.ensureLexicalDocRegistryEntry({
      path: file.path,
      generation,
      deleted: false,
      contentFingerprint: hashStableText(plainText),
    });
    const preparedDocuments = documents.map((document) => ({
      ...document,
      docRef: docRegistryEntry?.docRef ?? document.docRef,
      generation,
      content: plainText,
      aliases: metadata.aliases ?? "",
      tags: metadata.tags ?? "",
      headings: metadata.headings ?? "",
    }));
    await this.fileSnapshotStore.publishIndexedMetadata([
      {
        path: file.path,
        generation,
        aliasesText: metadata.aliases ?? "",
        tagsText: metadata.tags ?? "",
        headingsText: metadata.headings ?? "",
      },
    ]);
    await this.fileSnapshotStore.publishIndexedTexts([
      {
        path: file.path,
        generation,
        text: plainText,
      },
    ]);
    const result =
      (await this.applyPersistentLexicalRecoveryChanges([], [file], preparedDocuments)) ??
      (await this.addPreparedDocuments(file, preparedDocuments));
    if (result.failures.length > 0) {
      this.addLexicalIndexFailures(result.failures);
      return false;
    }
    this.clearLexicalIndexFailures([file.path]);
    this.notifyLexicalIndexedTextsCommitted([
      {
        path: file.path,
        generation,
      },
    ]);
    await this.upsertLexicalIndexedFileRef(file, generation);
    await this.markLexicalSnapshotDirty([file.path]);
    return true;
  }

  private async addPreparedDocuments(
    file: TFile,
    documents: readonly IndexedDocument[],
  ): Promise<LexicalAddDocumentsResult> {
    if (documents.length > 0) {
      await this.lexicalEngine.addDocuments(
        await this.attachLexicalDocRefs(documents),
      );
    }
    return {
      indexedFiles: [file],
      failures: [],
    };
  }

  private async commitMovedLexicalFileState(
    oldPath: string,
    file: TFile,
    generation = file.stat.mtime,
  ): Promise<boolean> {
    if (oldPath === file.path) {
      return await this.commitLexicalFileState(file, generation);
    }

    const { documents, indexedFiles, failures } =
      await this.dataProvider.generateAllIndexedDocuments([file]);
    if (
      failures.length > 0 ||
      documents.length === 0 ||
      indexedFiles.length === 0
    ) {
      if (failures.length > 0) {
        this.addLexicalIndexFailures(failures);
      }
      return false;
    }

    const indexedGeneration = documents[0].generation ?? generation;
    const plainText = documents[0].content ?? "";
    const contentFingerprint = hashStableText(plainText);
    const metadata = this.dataProvider.getIndexedDocumentMetadata(file);
    const previousDocRef = (await this.getLexicalDocRegistryEntry(oldPath))?.docRef;
    const movedRegistryEntry = await this.moveLexicalDocRegistryPath(
      oldPath,
      file.path,
      {
        generation: indexedGeneration,
        contentFingerprint,
      },
    );
    const docRegistryEntry =
      movedRegistryEntry ??
      (await this.ensureLexicalDocRegistryEntry({
        path: file.path,
        generation: indexedGeneration,
        deleted: false,
        contentFingerprint,
      }));
    const nextDocument = {
      ...documents[0],
      docRef: docRegistryEntry?.docRef ?? previousDocRef ?? documents[0].docRef,
      generation: indexedGeneration,
      content: plainText,
      aliases: metadata.aliases ?? documents[0].aliases ?? "",
      tags: metadata.tags ?? documents[0].tags ?? "",
      headings: metadata.headings ?? documents[0].headings ?? "",
    };
    await this.fileSnapshotStore.publishIndexedMetadata([
      {
        path: file.path,
        generation: indexedGeneration,
        aliasesText: nextDocument.aliases ?? "",
        tagsText: nextDocument.tags ?? "",
        headingsText: nextDocument.headings ?? "",
      },
    ]);
    await this.fileSnapshotStore.publishIndexedTexts([
      {
        path: file.path,
        generation: indexedGeneration,
        text: plainText,
      },
    ]);
    const moved = await this.lexicalEngine.moveDocument(oldPath, nextDocument);
    if (!moved) {
      return false;
    }

    this.clearLexicalIndexFailures([oldPath, file.path]);
    this.notifyLexicalIndexedTextsCommitted([
      {
        path: file.path,
        generation: indexedGeneration,
      },
    ]);
    await this.deleteLexicalIndexedFileRefs([oldPath]);
    await this.upsertLexicalIndexedFileRef(file, indexedGeneration);
    await this.fileSnapshotStore.removeFiles([oldPath]);
    await this.markLexicalSnapshotDirty([oldPath, file.path]);
    return true;
  }

  private async commitIndexedLexicalFiles(
    files: readonly TFile[],
  ): Promise<void> {
    if (files.length === 0) {
      return;
    }
    const publishRequests = await Promise.all(
      files.map(async (file) => {
        const text = await this.primeCurrentFileText(file, file.stat.mtime);
        return {
          path: file.path,
          generation: file.stat.mtime,
          text,
          contentFingerprint: hashStableText(text),
        };
      }),
    );
    await this.ensureLexicalDocRegistryEntries(
      publishRequests.map((request) => ({
        path: request.path,
        generation: request.generation,
        deleted: false,
        contentFingerprint: request.contentFingerprint,
      })),
    );
    await this.fileSnapshotStore.publishIndexedMetadata(
      files.map((file) => {
        const metadata = this.dataProvider.getIndexedDocumentMetadata(file);
        return {
          path: file.path,
          generation: file.stat.mtime,
          aliasesText: metadata.aliases ?? "",
          tagsText: metadata.tags ?? "",
          headingsText: metadata.headings ?? "",
        };
      }),
    );
    await this.fileSnapshotStore.publishIndexedTexts(
      publishRequests.map((request) => ({
        path: request.path,
        generation: request.generation,
        text: request.text,
      })),
    );
    this.notifyLexicalIndexedTextsCommitted(
      publishRequests.map((request) => ({
        path: request.path,
        generation: request.generation,
      })),
    );
    for (const file of files) {
      await this.upsertLexicalIndexedFileRef(file, file.stat.mtime);
    }
    await this.markLexicalSnapshotDirty(files.map((file) => file.path));
  }

  private async persistLexicalSearchSnapshotIfAvailable(): Promise<void> {
    await this.lexicalSnapshotCoordinator.persistCurrentArtifact();
  }

  private async publishRebuiltLexicalSnapshots(
    documents: readonly IndexedDocument[],
  ): Promise<void> {
    await this.fileSnapshotStore.publishIndexedTexts(
      documents.map(({ path, generation, content }) => ({
        path,
        generation,
        text: content ?? "",
      })),
    );
    await this.fileSnapshotStore.publishIndexedMetadata(
      documents.map(({ path, generation, aliases, tags, headings }) => ({
        path,
        generation,
        aliasesText: aliases,
        tagsText: tags,
        headingsText: headings,
      })),
    );
  }

  private async writeLexicalSearchSnapshotArtifact(): Promise<void> {
    if (this.lexicalEngine.supportsPersistentFileIndex()) {
      await this.lexicalEngine.persistFileIndexArtifact();
      await this.database.setLexicalQueryEvidenceReadyMarker(
        LEXICAL_QUERY_EVIDENCE_READY_VERSION,
      );
      if (!this.refreshingIndexes) {
        await this.clearPersistedLexicalMutationJournalEntries();
      }
      return;
    }
    const lexicalIndexData = this.lexicalEngine.serializeFileIndex();
    if (lexicalIndexData) {
      await this.database.setLexicalSearchSnapshot(lexicalIndexData);
      await this.database.setLexicalQueryEvidenceReadyMarker(
        LEXICAL_QUERY_EVIDENCE_READY_VERSION,
      );
      if (!this.refreshingIndexes) {
        await this.clearPersistedLexicalMutationJournalEntries();
      }
      return;
    }
    await this.database.deleteLexicalSearchSnapshot();
    await this.database.clearLexicalQueryEvidenceReadyMarker();
  }

  private addLexicalIndexFailures(
    failures: readonly LexicalIndexFailure[],
  ): void {
    if (failures.length === 0) {
      return;
    }
    for (const failure of failures) {
      this.lexicalIndexFailuresByPath.set(failure.file.path, failure);
    }
    this.logLexicalIndexFailures(failures);
    this.renderLexicalIndexFailureNotice();
    void this.persistLexicalRecoveryFailures(failures);
  }

  private clearLexicalIndexFailures(paths: readonly string[]): void {
    if (paths.length === 0 || this.lexicalIndexFailuresByPath.size === 0) {
      return;
    }
    for (const path of paths) {
      this.lexicalIndexFailuresByPath.delete(path);
    }
    this.renderLexicalIndexFailureNotice();
    void this.deletePersistedLexicalRecoveryStates(paths);
  }

  private async persistLexicalRecoveryFailures(
    failures: readonly LexicalIndexFailure[],
  ): Promise<void> {
    if (failures.length === 0) {
      return;
    }
    if (typeof this.database.bulkPutIndexRecoveryStates !== "function") {
      return;
    }

    const now = Date.now();
    const rows: IndexRecoveryStateRow[] = [];
    for (const failure of failures) {
      const docRegistryEntry = await this.ensureLexicalDocRegistryEntry({
        path: failure.file.path,
        generation: failure.file.stat.mtime,
        deleted: false,
      });
      rows.push({
        id: buildIndexRecoveryStateId("lexical", failure.file.path),
        engine: "lexical",
        docRef: docRegistryEntry?.docRef,
        path: failure.file.path,
        targetGeneration: failure.file.stat.mtime,
        mode: "incremental",
        recoveryKind: "failure",
        state: "retryable_ready",
        failureKind: "unknown",
        failureMessage: this.formatLexicalIndexError(failure.error),
        attemptCount: 1,
        lastFailedAt: now,
        nextRetryAt: null,
        isBlocking: false,
      });
    }

    try {
      await this.database.bulkPutIndexRecoveryStates(rows);
    } catch (error) {
      logger.warn("failed to persist lexical recovery state:", error);
    }
  }

  private async deletePersistedLexicalRecoveryStates(
    paths: readonly string[],
  ): Promise<void> {
    if (
      paths.length === 0 ||
      typeof this.database.deleteIndexRecoveryState !== "function"
    ) {
      return;
    }
    for (const path of paths) {
      try {
        await this.database.deleteIndexRecoveryState("lexical", path);
      } catch (error) {
        logger.warn(
          `failed to delete lexical recovery state for ${path}:`,
          error,
        );
      }
    }
  }

  private async resolveLexicalDocOperationDocRef(
    operation: DocOperation,
  ): Promise<DocRef | undefined> {
    if (operation instanceof DocMoveOperation) {
      return (await this.getLexicalDocRegistryEntry(operation.oldPath))?.docRef;
    }
    if (operation instanceof DocUpsertOperation) {
      return (
        await this.ensureLexicalDocRegistryEntry({
          path: operation.path,
          generation: operation.sourceGeneration,
          deleted: false,
        })
      )?.docRef;
    }
    return (await this.getLexicalDocRegistryEntry(operation.path))?.docRef;
  }

  private async persistPendingLexicalDocOperation(
    operation: DocOperation,
    pathOnly = false,
  ): Promise<void> {
    const database = this.database as Database & {
      putPendingDocOperation?: (row: PendingDocOperationRow) => Promise<void>;
    };
    if (!database.putPendingDocOperation) {
      return;
    }
    try {
      const docRef = pathOnly ? undefined : await this.resolveLexicalDocOperationDocRef(operation);
      await database.putPendingDocOperation(
        toPendingDocOperationRow(operation, docRef),
      );
    } catch (error) {
      logger.warn("failed to persist pending lexical doc operation:", error);
    }
  }

  private async persistLexicalMutationJournalEntry(
    operation: DocOperation,
  ): Promise<void> {
    const database = this.database as Database & {
      putLexicalMutationJournalEntry?: (
        row: LexicalMutationJournalRow,
      ) => Promise<void>;
    };
    if (!database.putLexicalMutationJournalEntry) {
      return;
    }
    try {
      const docRef = await this.resolveLexicalDocOperationDocRef(operation);
      await database.putLexicalMutationJournalEntry(
        toLexicalMutationJournalRow(operation, docRef),
      );
    } catch (error) {
      logger.warn("failed to persist lexical mutation journal entry:", error);
    }
  }

  private async deletePersistedPendingLexicalDocOperations(
    ids: readonly string[],
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const database = this.database as Database & {
      deletePendingDocOperations?: (ids: readonly string[]) => Promise<void>;
    };
    if (!database.deletePendingDocOperations) {
      return;
    }
    try {
      await database.deletePendingDocOperations(ids);
      this.lexicalEngine.notifyRecoveryReferencesReleased();
    } catch (error) {
      logger.warn("failed to delete pending lexical doc operations:", error);
    }
  }

  private async deletePersistedLexicalMutationJournalEntries(
    ids: readonly string[],
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const database = this.database as Database & {
      deleteLexicalMutationJournalEntries?: (
        ids: readonly string[],
      ) => Promise<void>;
    };
    if (!database.deleteLexicalMutationJournalEntries) {
      return;
    }
    try {
      await database.deleteLexicalMutationJournalEntries(ids);
      this.lexicalEngine.notifyRecoveryReferencesReleased();
    } catch (error) {
      logger.warn("failed to delete lexical mutation journal entries:", error);
    }
  }

  private async clearPersistedPendingLexicalDocOperations(): Promise<void> {
    const database = this.database as Database & {
      clearPendingDocOperations?: (
        engine?: PendingDocOperationRow["engine"],
      ) => Promise<void>;
    };
    if (!database.clearPendingDocOperations) {
      return;
    }
    try {
      await database.clearPendingDocOperations("lexical");
      this.lexicalEngine.notifyRecoveryReferencesReleased();
    } catch (error) {
      logger.warn("failed to clear pending lexical doc operations:", error);
    }
  }

  private async clearPersistedLexicalMutationJournalEntries(): Promise<void> {
    const database = this.database as Database & {
      clearLexicalMutationJournalEntries?: (
        engine?: LexicalMutationJournalRow["engine"],
      ) => Promise<void>;
    };
    if (!database.clearLexicalMutationJournalEntries) {
      return;
    }
    try {
      await database.clearLexicalMutationJournalEntries("lexical");
      this.lexicalEngine.notifyRecoveryReferencesReleased();
    } catch (error) {
      logger.warn("failed to clear lexical mutation journal entries:", error);
    }
  }

  private async listPersistedPendingLexicalDocOperations(): Promise<
    PendingDocOperationRow[]
  > {
    const database = this.database as Database & {
      getPendingDocOperations?: (
        engine?: PendingDocOperationRow["engine"],
      ) => Promise<PendingDocOperationRow[]>;
    };
    if (!database.getPendingDocOperations) {
      return [];
    }
    try {
      return await database.getPendingDocOperations("lexical");
    } catch (error) {
      logger.warn("failed to load pending lexical doc operations:", error);
      return [];
    }
  }

  private async listPersistedLexicalMutationJournalEntries(): Promise<
    LexicalMutationJournalRow[]
  > {
    const database = this.database as Database & {
      getLexicalMutationJournalEntries?: (
        engine?: LexicalMutationJournalRow["engine"],
      ) => Promise<LexicalMutationJournalRow[]>;
    };
    if (!database.getLexicalMutationJournalEntries) {
      return [];
    }
    try {
      return await database.getLexicalMutationJournalEntries("lexical");
    } catch (error) {
      logger.warn("failed to load lexical mutation journal entries:", error);
      return [];
    }
  }

  private async restorePersistedLexicalDocOperationsFromRows<
    TRow extends {
      id: string;
      docRef?: DocRef;
      path: string;
      createdAt: number;
    },
  >(
    rows: readonly TRow[],
    createOperation: (row: TRow) => DocOperation | null,
    deleteRows: (ids: readonly string[]) => Promise<void>,
  ): Promise<DocOperation[]> {
    if (rows.length === 0) {
      return [];
    }
    const currFiles = new Map(
      this.dataProvider
        .allFilesToBeIndexed()
        .map((file) => [file.path, file] as const),
    );
    const docRegistryByRef = new Map(
      (await this.listLexicalDocRegistryEntries()).map((row) => [row.docRef, row]),
    );
    const operations: DocOperation[] = [];
    const invalidIds: string[] = [];
    for (const row of [...rows].sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt - right.createdAt;
      }
      return left.id.localeCompare(right.id);
    })) {
      const registryEntry =
        row.docRef !== undefined ? docRegistryByRef.get(row.docRef) : undefined;
      const normalizedRow =
        !registryEntry
          ? row
          : {
              ...row,
              path: registryEntry.path,
            };
      const operation = createOperation(normalizedRow);
      if (!operation) {
        invalidIds.push(row.id);
        continue;
      }
      if (
        (operation instanceof DocUpsertOperation ||
          operation instanceof DocMoveOperation) &&
        !currFiles.has(operation.path)
      ) {
        invalidIds.push(row.id);
        continue;
      }
      if (
        operation instanceof DocDeleteOperation &&
        currFiles.has(operation.path)
      ) {
        invalidIds.push(row.id);
        continue;
      }
      operations.push(operation);
    }
    if (invalidIds.length > 0) {
      await deleteRows(invalidIds);
    }
    return operations;
  }

  private async restorePersistedPendingLexicalDocOperations(): Promise<
    DocOperation[]
  > {
    return await this.restorePersistedLexicalDocOperationsFromRows(
      await this.listPersistedPendingLexicalDocOperations(),
      fromPendingDocOperationRow,
      async (ids) => await this.deletePersistedPendingLexicalDocOperations(ids),
    );
  }

  private async restorePersistedLexicalMutationJournalEntries(): Promise<{
    hadRows: boolean;
    operations: DocOperation[];
  }> {
    const rows = await this.listPersistedLexicalMutationJournalEntries();
    return {
      hadRows: rows.length > 0,
      operations: await this.restorePersistedLexicalDocOperationsFromRows(
        rows,
        fromLexicalMutationJournalRow,
        async (ids) => await this.deletePersistedLexicalMutationJournalEntries(ids),
      ),
    };
  }

  private notifyDatabaseOpenRecovery(
    report: DatabaseOpenRecoveryReport,
  ): void {
    if (report.mode === "targeted-reset") {
      new MyNotice(
        "Local Clever Search indexes were rebuilt after a Dexie schema repair. Settings and token stats were preserved.",
        12000,
      );
      return;
    }

    new MyNotice(
      "Local Clever Search database was rebuilt after a Dexie schema repair. Settings were preserved; token stats may have been reset.",
      12000,
    );
  }

  private async listLexicalRecoveryStates(): Promise<IndexRecoveryStateRow[]> {
    if (typeof this.database.getIndexRecoveryStates !== "function") {
      return [];
    }
    try {
      return await this.database.getIndexRecoveryStates("lexical");
    } catch (error) {
      logger.warn("failed to load persisted lexical recovery state:", error);
      return [];
    }
  }

  private shouldKeepPersistedLexicalRecoveryState(
    row: IndexRecoveryStateRow,
    currFiles: ReadonlyMap<string, TFile>,
    previousIndexedFileRefs: ReadonlyMap<string, BaseIndexedFileRef>,
  ): boolean {
    if (!Number.isFinite(row.targetGeneration) || row.targetGeneration <= 0) {
      return false;
    }

    const file = currFiles.get(row.path);
    if (!file) {
      return false;
    }

    if (file.stat.mtime > row.targetGeneration) {
      return false;
    }

    const previousIndexedFileRef = previousIndexedFileRefs.get(row.path);
    if (!previousIndexedFileRef) {
      return true;
    }

    return previousIndexedFileRef.generation < row.targetGeneration;
  }

  private async restorePersistedLexicalRecoveryState(): Promise<number> {
    await this.ensureLexicalIndexedFileRefsLoaded();
    const rows = await this.listLexicalRecoveryStates();
    if (rows.length === 0) {
      return 0;
    }

    const currFiles = new Map(
      this.dataProvider
        .allFilesToBeIndexed()
        .map((file) => [file.path, file] as const),
    );
    const docRegistryByRef = new Map(
      (await this.listLexicalDocRegistryEntries()).map((row) => [row.docRef, row]),
    );
    let restoredCount = 0;

    for (const row of rows) {
      let effectivePath = row.path;
      let file = currFiles.get(effectivePath);
      if (!file && row.docRef !== undefined) {
        const movedRegistryEntry = docRegistryByRef.get(row.docRef);
        const movedFile = movedRegistryEntry
          ? currFiles.get(movedRegistryEntry.path)
          : undefined;
        if (movedRegistryEntry && movedFile) {
          effectivePath = movedRegistryEntry.path;
          file = movedFile;
          if (
            effectivePath !== row.path &&
            typeof this.database.moveIndexRecoveryState === "function"
          ) {
            try {
              await this.database.moveIndexRecoveryState(
                "lexical",
                row.path,
                effectivePath,
              );
            } catch (error) {
              logger.warn(
                `failed to move lexical recovery state from ${row.path} to ${effectivePath}:`,
                error,
              );
            }
          }
        }
      }

      if (
        !this.shouldKeepPersistedLexicalRecoveryState(
          { ...row, path: effectivePath },
          currFiles,
          this.lexicalIndexedFileRefsByPath,
        )
      ) {
        await this.deletePersistedLexicalRecoveryStates(
          effectivePath === row.path ? [row.path] : [row.path, effectivePath],
        );
        continue;
      }

      if (this.lexicalIndexFailuresByPath.has(effectivePath)) {
        continue;
      }

      if (!file) {
        await this.deletePersistedLexicalRecoveryStates(
          effectivePath === row.path ? [row.path] : [row.path, effectivePath],
        );
        continue;
      }

      this.lexicalIndexFailuresByPath.set(effectivePath, {
        file,
        error: new Error(
          row.failureMessage ?? "Recovered persisted lexical failure state",
        ),
      });
      restoredCount += 1;
    }

    if (restoredCount > 0) {
      this.renderLexicalIndexFailureNotice();
    }
    return restoredCount;
  }

  private shouldAutoRetryRestoredLexicalFailures(
    plan: LexicalBootstrapPlan,
  ): boolean {
    return (
      !plan.needsFullReindex &&
      !plan.needsRefHeal &&
      (!plan.persistentRecoveryPlan ||
        plan.persistentRecoveryPlan.status === "up_to_date")
    );
  }

  private shouldReplayPersistedPendingLexicalDocOperations(
    plan: LexicalBootstrapPlan,
  ): boolean {
    return (
      !plan.needsFullReindex &&
      !plan.needsRefHeal &&
      (!plan.persistentRecoveryPlan ||
        plan.persistentRecoveryPlan.status === "up_to_date")
    );
  }

  private async replayPersistedPendingLexicalDocOperations(): Promise<void> {
    if (this.lexicalStartupPendingOperations.length === 0) {
      return;
    }
    const operations = [...this.lexicalStartupPendingOperations];
    await this.docOperationsHandler({
      rawOperations: operations,
      reducedBatch: reduceDocOperations(operations),
    });
    this.lexicalStartupPendingOperations = [];
  }

  private logLexicalIndexFailures(
    failures: readonly LexicalIndexFailure[],
  ): void {
    console.groupCollapsed(
      `[clever-search] Lexical indexing skipped ${failures.length} file(s)`,
    );
    failures.forEach((failure) => {
      console.error(
        `[clever-search] ${failure.file.path}\nReason: ${this.formatLexicalIndexError(failure.error)}`,
        failure.error,
      );
    });
    console.groupEnd();
  }

  private formatLexicalIndexError(error: unknown): string {
    if (error instanceof Error) {
      return `${error.name}: ${error.message}`;
    }
    return String(error);
  }

  private renderLexicalIndexFailureNotice(): void {
    const failureCount = this.lexicalIndexFailuresByPath.size;
    if (failureCount === 0) {
      this.hideLexicalIndexFailureNotice();
      return;
    }
    if (
      !this.lexicalIndexFailureNotice ||
      !this.lexicalIndexFailureNotice.noticeEl.isConnected
    ) {
      this.lexicalIndexFailureNotice = new Notice("", 0);
    }

    const fragment = document.createDocumentFragment();
    const messageEl = document.createElement("div");
    messageEl.textContent = this.buildLexicalFailureNotice(failureCount);
    fragment.appendChild(messageEl);

    const actionRow = document.createElement("div");
    actionRow.style.marginTop = "0.5em";
    const retryButton = document.createElement("button");
    retryButton.textContent = this.lexicalFailureRetryInFlight
      ? `Retrying failures... (${failureCount})`
      : `Retry failures (${failureCount})`;
    retryButton.disabled = this.lexicalFailureRetryInFlight;
    retryButton.onclick = () => {
      void this.retryLexicalIndexFailures();
    };
    actionRow.appendChild(retryButton);
    fragment.appendChild(actionRow);

    const footerEl = document.createElement("div");
    footerEl.textContent = "(clever-search)";
    footerEl.style.marginTop = "0.35em";
    fragment.appendChild(footerEl);

    this.lexicalIndexFailureNotice.setMessage(fragment);
  }

  private hideLexicalIndexFailureNotice(): void {
    if (this.lexicalIndexFailureNotice) {
      this.lexicalIndexFailureNotice.hide();
      this.lexicalIndexFailureNotice = null;
    }
  }

  private buildLexicalFailureNotice(failureCount: number): string {
    return `${failureCount} file(s) were skipped during lexical indexing. Retry the remaining failures or open the console for details.`;
  }

  private async retryLexicalIndexFailures(): Promise<void> {
    if (
      this.lexicalFailureRetryInFlight ||
      this.lexicalIndexFailuresByPath.size === 0
    ) {
      return;
    }
    const failuresToRetry = Array.from(
      this.lexicalIndexFailuresByPath.values(),
    );
    const attemptedPaths = new Set(
      failuresToRetry.map((failure) => failure.file.path),
    );
    this.lexicalFailureRetryInFlight = true;
    this.renderLexicalIndexFailureNotice();
    try {
      const result = await this.addDocuments(
        failuresToRetry.map((failure) => failure.file),
      );
      if (result.indexedFiles.length > 0) {
        await this.commitIndexedLexicalFiles(result.indexedFiles);
        await this.persistLexicalSearchSnapshotIfAvailable();
      }
      for (const path of attemptedPaths) {
        this.lexicalIndexFailuresByPath.delete(path);
      }
      for (const failure of result.failures) {
        this.lexicalIndexFailuresByPath.set(failure.file.path, failure);
      }
      if (result.failures.length > 0) {
        await this.persistLexicalRecoveryFailures(result.failures);
        this.logLexicalIndexFailures(result.failures);
      }
    } catch (error) {
      logger.error("lexical failure retry failed:", error);
      new MyNotice(
        "Retrying lexical failures failed. Check the console for details.",
        7000,
      );
    } finally {
      this.lexicalFailureRetryInFlight = false;
      this.renderLexicalIndexFailureNotice();
    }
  }

  private async deleteLexicalFileState(
    paths: readonly string[],
  ): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    await this.deleteDocuments(Array.from(paths));
    await this.fileSnapshotStore.removeFiles(paths);
    await this.deleteLexicalIndexedFileRefs(paths);
    await this.markLexicalSnapshotDirty(paths);
  }

  private async handleDeleteOperation(path: string): Promise<void> {
    this.cancelHybridRepair(path);
    await this.clearFailedHybridEmbedding(path);
    this.clearLexicalIndexFailures([path]);
    await this.deleteLexicalFileState([path]);
    if (this.hybridEngine.isEnabled()) {
      await this.deleteHybridFileAndRefreshRuntimeStatus(path);
    }
  }

  private async handleUpsertOperation(
    path: string,
    sourceGeneration?: number,
  ): Promise<void> {
    const file = this.dataProvider.getFileByPath(path);
    if (!file || !this.dataProvider.isIndexable(file)) {
      await this.handleDeleteOperation(path);
      return;
    }

    await this.primeCurrentFileText(file, sourceGeneration);
    await this.commitLexicalFileState(file);
    if (
      this.hybridEngine.isEnabled() &&
      this.hybridEngine.shouldIndexPath(file.path)
    ) {
      this.enqueueHybridRepair({
        path: file.path,
        mode: "incremental",
        reason: "runtime-incremental-edit",
        sourceGeneration: file.stat.mtime,
      });
      return;
    }

    if (this.hybridEngine.isEnabled()) {
      await this.hybridEngine.deleteFile(path);
    }
  }

  private async handleMoveOperation(
    oldPath: string,
    newPath: string,
    requiresReindex: boolean,
    sourceGeneration?: number,
  ): Promise<void> {
    if (oldPath === newPath) {
      this.cancelHybridRepair(oldPath);
      this.clearLexicalIndexFailures([oldPath]);
      await this.handleUpsertOperation(newPath, sourceGeneration);
      return;
    }

    const canAttemptHybridMoveReuse =
      !requiresReindex && this.hybridEngine.isEnabled();

    this.cancelHybridRepair(oldPath);
    this.cancelHybridRepair(newPath);
    this.clearLexicalIndexFailures([oldPath, newPath]);

    const file = this.dataProvider.getFileByPath(newPath);
    if (!file || !this.dataProvider.isIndexable(file)) {
      await this.deleteLexicalFileState([oldPath]);
      await this.clearFailedHybridEmbedding(oldPath);
      await this.handleDeleteOperation(newPath);
      if (this.hybridEngine.isEnabled()) {
        await this.hybridEngine.deleteFile(oldPath);
      }
      return;
    }

    const currentPlainText = await this.primeCurrentFileText(file, sourceGeneration);
    const canReuseHybridState =
      canAttemptHybridMoveReuse &&
      (await this.canReuseMovedHybridState(oldPath, currentPlainText));
    const movedLexical = await this.commitMovedLexicalFileState(
      oldPath,
      file,
      sourceGeneration ?? file.stat.mtime,
    );
    if (!movedLexical) {
      await this.deleteLexicalFileState([oldPath, newPath]);
      await this.commitLexicalFileState(file);
    }

    if (
      !this.hybridEngine.isEnabled() ||
      !this.hybridEngine.shouldIndexPath(file.path)
    ) {
      await this.clearFailedHybridEmbedding(oldPath);
      await this.clearFailedHybridEmbedding(newPath);
      if (this.hybridEngine.isEnabled()) {
        await this.hybridEngine.deleteFile(oldPath);
        await this.hybridEngine.deleteFile(newPath);
      }
      return;
    }

    const basenameChanged =
      FileUtil.getBasename(oldPath) !== FileUtil.getBasename(newPath);
    const moved =
      canReuseHybridState && !basenameChanged
        ? await this.hybridEngine.moveFile(oldPath, newPath, file.stat.mtime)
        : false;

    if (moved) {
      await this.moveFailedHybridEmbedding(oldPath, newPath);
      return;
    }

    await this.clearFailedHybridEmbedding(oldPath);
    await this.clearFailedHybridEmbedding(newPath);
    await this.hybridEngine.deleteFile(oldPath);
    await this.hybridEngine.deleteFile(newPath);

    this.enqueueHybridRepair({
      path: file.path,
      mode: basenameChanged ? "full" : "incremental",
      reason: basenameChanged
        ? "runtime-basename-changed-full-rebuild"
        : "runtime-incremental-edit",
      sourceGeneration: file.stat.mtime,
    });
  }

  private async canReuseMovedHybridState(
    path: string,
    currentPlainText: string,
  ): Promise<boolean> {
    const indexedFileRef = await this.fileSnapshotStore.getHybridIndexedFileRef(path);
    if (!indexedFileRef || indexedFileRef.generation === undefined) {
      return false;
    }

    const generationKey = buildHybridGenerationKey(
      indexedFileRef.docRef,
      indexedFileRef.generation,
    );
    const [snapshotRow, shadowRow] = await Promise.all([
      this.database.db.fileSnapshots.get(generationKey),
      this.database.db.hybridDirtyShadows.get(generationKey),
    ]);

    if (snapshotRow?.generation === undefined || shadowRow !== undefined) {
      return false;
    }

    return (
      snapshotRow.generation === indexedFileRef.generation &&
      hashStableText(snapshotRow.plainText) === hashStableText(currentPlainText)
    );
  }

  private async primeCurrentFileText(
    file: TFile,
    _sourceGeneration?: number,
  ): Promise<string> {
    return await this.dataProvider.readPlainText(file);
  }

  private enqueueHybridRepair(
    task: Omit<HybridRepairTask, "eligibleAt" | "enqueuedAt"> & {
      eligibleAt?: number;
      notifyRuntimeStatusChanged?: boolean;
    },
  ): void {
    const shouldNotify = task.notifyRuntimeStatusChanged !== false;
    const nextTask: HybridRepairTask = {
      ...task,
      eligibleAt: task.eligibleAt ?? Date.now(),
      enqueuedAt: Date.now(),
    };
    const existing = this.hybridRepairQueue.get(task.path);
    if (!existing) {
      this.hybridRepairQueue.set(task.path, nextTask);
      this.scheduleHybridRepairFlush();
      if (shouldNotify) {
        this.notifyHybridRuntimeStatusChanged();
      }
      return;
    }

    this.hybridRepairQueue.set(task.path, {
      path: task.path,
      mode:
        existing.mode === "full" || nextTask.mode === "full"
          ? "full"
          : "incremental",
      reason: nextTask.reason,
      eligibleAt:
        nextTask.mode === "full"
          ? Date.now()
          : Math.min(existing.eligibleAt, nextTask.eligibleAt),
      enqueuedAt: Math.min(existing.enqueuedAt, nextTask.enqueuedAt),
      sourceGeneration:
        existing.sourceGeneration === undefined
          ? nextTask.sourceGeneration
          : nextTask.sourceGeneration === undefined
            ? existing.sourceGeneration
            : Math.max(existing.sourceGeneration, nextTask.sourceGeneration),
    });
    this.scheduleHybridRepairFlush();
    if (shouldNotify) {
      this.notifyHybridRuntimeStatusChanged();
    }
  }

  private cancelHybridRepair(path: string): void {
    const didDelete = this.hybridRepairQueue.delete(path);
    if (this.hybridRepairQueue.size === 0 && this.hybridRepairFlushTimer) {
      clearTimeout(this.hybridRepairFlushTimer);
      this.hybridRepairFlushTimer = null;
    }
    if (didDelete) {
      this.notifyHybridRuntimeStatusChanged();
    }
  }

  private clearHybridRepairScheduler(): void {
    if (this.hybridRepairFlushTimer) {
      clearTimeout(this.hybridRepairFlushTimer);
      this.hybridRepairFlushTimer = null;
    }
    this.hybridRepairQueue.clear();
    this.hybridRepairInFlightPaths.clear();
    this.hybridRepairPendingPersistPaths.clear();
    this.hybridRepairAbortController?.abort();
    this.hybridRepairAbortController = null;
    this.hybridRepairGeneration += 1;
    this.notifyHybridRuntimeStatusChanged();
  }

  private cancelActiveHybridRepairs(reason: string): void {
    const queuedCount = this.hybridRepairQueue.size;
    const inFlightCount = this.hybridRepairInFlightPaths.size;
    const pendingPersistCount = this.hybridRepairPendingPersistPaths.size;
    if (this.hybridRepairFlushTimer) {
      clearTimeout(this.hybridRepairFlushTimer);
      this.hybridRepairFlushTimer = null;
    }
    this.hybridRepairQueue.clear();
    this.hybridRepairPendingPersistPaths.clear();
    this.hybridRepairAbortController?.abort();
    this.hybridRepairAbortController = null;
    this.hybridRepairGeneration += 1;
    this.hideActiveHybridProgressNotices();
    if (queuedCount > 0 || inFlightCount > 0 || pendingPersistCount > 0) {
      logger.debug(
        `cancelled active hybrid repairs for ${reason}: queued=${queuedCount}, inFlight=${inFlightCount}, pendingPersist=${pendingPersistCount}`,
      );
      this.notifyHybridRuntimeStatusChanged();
    }
  }

  private isHybridRepairRunCancelled(
    runGeneration: number,
    signal?: AbortSignal,
  ): boolean {
    return signal?.aborted === true || runGeneration !== this.hybridRepairGeneration;
  }

  private throwIfHybridRepairRunCancelled(
    runGeneration: number,
    signal?: AbortSignal,
  ): void {
    if (!this.isHybridRepairRunCancelled(runGeneration, signal)) {
      return;
    }
    const error = new Error("Hybrid repair cancelled");
    error.name = "AbortError";
    throw error;
  }

  private isHybridAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
  }

  private hideActiveHybridProgressNotices(): void {
    for (const notice of this.activeHybridProgressNotices) {
      notice.hide();
    }
    this.activeHybridProgressNotices.clear();
  }

  private clearHybridFailedEmbeddingState(): void {
    this.hybridRecoveryCoordinator.resetRuntimeState();
  }

  private scheduleHybridRepairFlush(): void {
    if (this.refreshingIndexes || this.hybridRepairWorker) {
      return;
    }
    const delayMs = this.getNextHybridRepairDelayMs();
    if (delayMs === null) {
      return;
    }
    if (this.hybridRepairFlushTimer) {
      clearTimeout(this.hybridRepairFlushTimer);
    }
    this.hybridRepairFlushTimer = setTimeout(() => {
      this.hybridRepairFlushTimer = null;
      void this.flushHybridRepairQueue();
    }, delayMs);
  }

  private getNextHybridRepairDelayMs(): number | null {
    let earliestAt = Number.POSITIVE_INFINITY;
    for (const task of this.hybridRepairQueue.values()) {
      earliestAt = Math.min(earliestAt, task.eligibleAt);
    }
    if (!Number.isFinite(earliestAt)) {
      return null;
    }
    return Math.max(0, earliestAt - Date.now());
  }

  private async flushHybridRepairQueue(duringRefresh = false): Promise<void> {
    if (this.refreshingIndexes && !duringRefresh) {
      return;
    }
    if (this.hybridRepairWorker) {
      return await this.hybridRepairWorker;
    }

    const readyTasks = Array.from(this.hybridRepairQueue.values())
      .filter((task) => task.eligibleAt <= Date.now())
      .sort((left, right) => left.enqueuedAt - right.enqueuedAt);
    if (readyTasks.length === 0) {
      this.scheduleHybridRepairFlush();
      return;
    }

    for (const task of readyTasks) {
      this.hybridRepairQueue.delete(task.path);
      this.hybridRepairPendingPersistPaths.add(task.path);
    }
    if (readyTasks.length > 0) {
      this.notifyHybridRuntimeStatusChanged();
    }

    const failures: HybridIndexFailure[] = [];
    const worker = (async () => {
      try {
        await this.runHybridRepairTasks(readyTasks, null, 0, failures);
        await this.hybridEngine.persistIndicesForBatch();
      } finally {
        for (const task of readyTasks) {
          this.hybridRepairPendingPersistPaths.delete(task.path);
        }
        this.hybridRepairWorker = null;
        await this.maintainHybridFreshness();
        this.scheduleHybridRepairFlush();
        this.notifyHybridRuntimeStatusChanged();
      }
    })();
    this.hybridRepairWorker = worker;
    await worker;
    if (failures.length > 0) {
      this.noticeHybridIndexFailures(failures);
    }
  }

  private async prepareLexicalBootstrapPlan(): Promise<LexicalBootstrapPlan> {
    logger.trace("Init lexical engine...");
    const supportsSerializedIndex =
      this.lexicalEngine.supportsSerializedFileIndex();
    const supportsPersistentIndex =
      this.lexicalEngine.supportsPersistentFileIndex();
    const lexicalQueryEvidenceReady =
      supportsSerializedIndex || supportsPersistentIndex
        ? await this.database.hasLexicalQueryEvidenceReadyMarker()
        : false;
    const lexicalSnapshotDirty = supportsSerializedIndex && !supportsPersistentIndex
      ? await this.hasLexicalSnapshotDirtyMarker()
      : false;
    const canRestorePersistedIndex =
      devOption.loadIndexFromDatabase &&
      !this.shouldForceRefresh &&
      (supportsPersistentIndex || supportsSerializedIndex);
    if (supportsPersistentIndex && canRestorePersistedIndex) {
      if (!lexicalQueryEvidenceReady) {
        return {
          needsFullReindex: true,
          needsRefHeal: false,
          persistentRecoveryPlan: null,
        };
      }
      const restored = await this.lexicalEngine.restorePersistedFileIndex();
      if (!restored) {
        await this.invalidateLexicalQueryEvidenceReadyMarker();
        return {
          needsFullReindex: true,
          needsRefHeal: false,
          persistentRecoveryPlan: null,
        };
      }
      await this.reloadLexicalIndexedFileRefs();
      this.lexicalStartupFingerprintDriftPaths =
        await this.findLexicalStartupFingerprintDriftPaths();
      const persistentRecoveryPlan = this.mergeFingerprintDriftIntoRecoveryPlan(
        await this.lexicalEngine.planPersistentRecovery(
          this.buildCurrentLexicalIndexedFileRefs(),
        ),
      );
      if (persistentRecoveryPlan?.status === "needs_full_rebuild") {
        logger.warn(
          `Persisted lexical recovery requires full rebuild: ${persistentRecoveryPlan.reason}`,
        );
        this.lexicalEngine.clearIndex();
        await this.invalidateLexicalQueryEvidenceReadyMarker();
        return {
          needsFullReindex: true,
          needsRefHeal: false,
          persistentRecoveryPlan,
        };
      }
      await this.noticeLegacyOversizedShards();
      return {
        needsFullReindex: false,
        needsRefHeal:
          persistentRecoveryPlan === null
            ? !this.isLexicalEngineUpToDate
            : persistentRecoveryPlan.status === "needs_heal",
        persistentRecoveryPlan,
      };
    }
    let prevData: SerializedFileSearchIndex | null;
    if (
      !devOption.loadIndexFromDatabase ||
      this.shouldForceRefresh ||
      !supportsSerializedIndex ||
      lexicalSnapshotDirty ||
      !lexicalQueryEvidenceReady
    ) {
      prevData = null;
    } else {
      prevData = await this.database.getLexicalSearchSnapshot();
    }

    if (lexicalSnapshotDirty) {
      await this.database.deleteLexicalSearchSnapshot();
    }

    if (!prevData) {
      return {
        needsFullReindex: true,
        needsRefHeal: false,
        persistentRecoveryPlan: null,
      };
    }

    await this.database.deleteLexicalSearchSnapshot();
    logger.trace("Previous lexical search snapshot is found.");
    const isSuccessful = await this.lexicalEngine.reIndexAll(prevData);
    if (!isSuccessful) {
      new MyNotice(
        t("Database has been updated. Automatically rebuilding the lexical index..."),
        7000,
      );
      return {
        needsFullReindex: true,
        needsRefHeal: false,
        persistentRecoveryPlan: null,
      };
    }
    await this.reloadLexicalIndexedFileRefs();
    this.lexicalStartupFingerprintDriftPaths =
      await this.findLexicalStartupFingerprintDriftPaths();
    if (this.shouldForceLexicalRebuildAfterSnapshotRestore()) {
      logger.warn(
        "Restored lexical snapshot is inconsistent with persisted lexical indexed refs. Rebuilding lexical index.",
      );
      new MyNotice("Lexical snapshot drift detected. Rebuilding the lexical index...", 5000);
      this.lexicalEngine.clearIndex();
      return {
        needsFullReindex: true,
        needsRefHeal: false,
        persistentRecoveryPlan: null,
      };
    }

    return {
      needsFullReindex: false,
      needsRefHeal:
        !this.isLexicalEngineUpToDate ||
        this.lexicalStartupFingerprintDriftPaths.size > 0,
      persistentRecoveryPlan: null,
    };
  }

  private async noticeLegacyOversizedShards(): Promise<void> {
    if (this.legacyOversizedShardNoticeShown || this.isUnloaded) return;
    try {
      const registry = await this.database.db.coverageLexicalV3ShardRegistry.toArray();
      if (this.legacyOversizedShardNoticeShown || this.isUnloaded ||
          !hasLegacyOversizedShards(registry)) return;
      this.legacyOversizedShardNoticeShown = true;
      new MyNotice(t("searchNotice.legacyOversizedShards"), 12000);
    } catch (error) {
      // An advisory check must never fail index restore or request a rebuild.
      logger.warn("Could not check for legacy oversized lexical shards:", error);
    }
  }

  private shouldForceLexicalRebuildAfterSnapshotRestore(): boolean {
    const restoredDocCount = this.lexicalEngine.getIndexedDocumentCount();
    if (restoredDocCount === null) {
      return false;
    }
    const persistedRefCount = this.lexicalIndexedFileRefsByPath.size;
    if (persistedRefCount > 0 && restoredDocCount !== persistedRefCount) {
      return true;
    }
    if (restoredDocCount === 0) {
      return this.dataProvider.allFilesToBeIndexed().length > 0;
    }
    return false;
  }

  private async healLexicalBootstrapPlan(
    plan: LexicalBootstrapPlan,
  ): Promise<void> {
    this.lexicalStartupFailureRetryPending = false;
    this.lexicalStartupPendingOperations = [];
    if (plan.needsFullReindex) {
      await this.reindexLexicalEngineWithCurrFiles();
    } else if (
      plan.persistentRecoveryPlan &&
      plan.persistentRecoveryPlan.status === "needs_heal"
    ) {
      await this.applyLexicalPersistentRecoveryPlan(plan.persistentRecoveryPlan);
    } else if (plan.needsRefHeal) {
      await this.updateLexicalIndexedFileRefsByMtime();
    } else {
      await this.ensureLexicalIndexedFileRefsLoaded();
    }
    this.lexicalStartupFingerprintDriftPaths.clear();

    const restoredFailureCount =
      await this.restorePersistedLexicalRecoveryState();
    this.lexicalStartupFailureRetryPending =
      restoredFailureCount > 0 &&
      this.shouldAutoRetryRestoredLexicalFailures(plan);
    if (this.shouldReplayPersistedPendingLexicalDocOperations(plan)) {
      const journalRestore =
        await this.restorePersistedLexicalMutationJournalEntries();
      if (journalRestore.hadRows) {
        await this.clearPersistedPendingLexicalDocOperations();
        this.lexicalStartupPendingOperations = journalRestore.operations;
      } else {
        this.lexicalStartupPendingOperations =
          await this.restorePersistedPendingLexicalDocOperations();
      }
    } else {
      await this.clearPersistedPendingLexicalDocOperations();
      await this.clearPersistedLexicalMutationJournalEntries();
    }
  }

  private async commitLexicalBootstrapPlan(): Promise<void> {
    logger.trace("Lexical engine is ready");
    const capturedOperations = this.finishLexicalStartupOperationCapture();
    this.lexicalStartupPendingOperations = this.mergeLexicalStartupOperations([
      ...this.lexicalStartupPendingOperations,
      ...capturedOperations,
    ]);
    await this.pendingLexicalOperationPersistence;
    await this.persistLexicalSearchSnapshotIfAvailable();
    if (this.lexicalStartupPendingOperations.length > 0) {
      await this.replayPersistedPendingLexicalDocOperations();
      await this.persistLexicalSearchSnapshotIfAvailable();
    }
    if (this.lexicalStartupFailureRetryPending) {
      this.lexicalStartupFailureRetryPending = false;
      void this.retryLexicalIndexFailures();
    }
  }

  private async initHybridEngine(): Promise<HybridRefreshResult | null> {
    const plan = await this.hybridBootstrapCoordinator.preparePlan();
    const summary = await this.hybridBootstrapCoordinator.healPlan(plan);
    return {
      hadWork: this.didHybridBootstrapDoWork(plan),
      failedFiles: summary?.failedFiles ?? 0,
      fallbackNoticeKey: summary?.fallbackNoticeKey ?? null,
    };
  }

  private async prepareHybridBootstrapPlan(): Promise<HybridBootstrapPlan | null> {
    return await this.hybridBootstrapCoordinator.preparePlan();
  }

  private async healHybridBootstrapPlan(
    plan: HybridBootstrapPlan | null,
  ): Promise<HybridBootstrapSummary | null> {
    return await this.hybridBootstrapCoordinator.healPlan(plan);
  }

  private async reindexLexicalEngineWithCurrFiles({
    readFresh = false,
    pruneSharedFiles = true,
  } = {}) {
    logger.trace("Indexing the whole vault...");
    const filesToIndex = this.dataProvider.allFilesToBeIndexed();
    const indexedPaths = new Set<string>(filesToIndex.map((file) => file.path));
    const progressNotice = new LexicalIndexProgressNotice({
      stage: "reading",
      processedFiles: 0,
      totalFiles: filesToIndex.length,
    });
    const totalBytes = filesToIndex.reduce((sum, file) => sum + file.stat.size, 0);
    const sizeKb = totalBytes / 1024;
    if (totalBytes > 128 * 1024 * 1024) {
      const sizeText = (sizeKb / 1024).toFixed(2) + " MB";
      new MyNotice(
        `${sizeText} ${t("files need to be indexed. Obsidian may freeze for a while")}`,
        7000,
      );
    }
    const successfulFiles: TFile[] = [];
    const rebuiltRefs: BaseIndexedFileRef[] = [];
    const failures: LexicalIndexFailure[] = [];
    let processedFiles = 0;
    const reindexBatches = this.buildLexicalReindexBatches(filesToIndex);
    try {
      this.lexicalEngine.beginBatchReindex();
      try {
        for (let index = 0; index < reindexBatches.length; index += 1) {
          const batchFiles = reindexBatches[index];
          if (readFresh) {
            const prepared = await this.prepareLexicalDocuments(batchFiles, true);
            const documents = await this.attachLexicalDocRefs(prepared.documents);
            if (documents.length > 0) {
              await this.lexicalEngine.addDocuments(documents);
              await this.publishRebuiltLexicalSnapshots(documents);
              for (const { path, generation, docRef, size } of documents) {
                if (generation !== undefined) {
                  rebuiltRefs.push({ path, generation, docRef, size });
                }
              }
            }
            failures.push(...prepared.failures);
          } else {
            const batchResult = await this.addDocuments(batchFiles);
            successfulFiles.push(...batchResult.indexedFiles);
            failures.push(...batchResult.failures);
          }
          processedFiles += batchFiles.length;
          progressNotice.update({
            stage: "reading",
            processedFiles,
            totalFiles: filesToIndex.length,
          });
          if (index + 1 < reindexBatches.length) {
            await MyLib.sleep(0);
          }
        }
        await this.lexicalEngine.finishBatchReindex((progress) => {
          progressNotice.update({
            stage: "building",
            phase: progress.phase,
            processedBytes: progress.processedBytes,
            totalBytes: progress.totalBytes,
            processedFiles: progress.processedFiles,
            totalFiles: progress.totalFiles,
          });
        });
      } catch (error) {
        this.lexicalEngine.abortBatchReindex();
        throw error;
      }
      progressNotice.update({ stage: "writing_snapshot" });
      if (readFresh) {
        await this.database.setLexicalIndexedFileRefs(rebuiltRefs);
        await this.reloadLexicalIndexedFileRefs();
        this.notifyLexicalIndexedTextsCommitted(rebuiltRefs);
      } else {
        await this.saveLexicalIndexedFileRefs(successfulFiles);
        await this.commitIndexedLexicalFiles(successfulFiles);
      }
      if (pruneSharedFiles) {
        await this.fileSnapshotStore.retainOnlyFiles(indexedPaths);
      }
      await this.markLexicalSnapshotDirty();
      this.clearLexicalIndexFailures(Array.from(indexedPaths));
      if (failures.length > 0) {
        this.addLexicalIndexFailures(failures);
      }
      this.isLexicalEngineUpToDate = failures.length === 0;
    } finally {
      progressNotice.hide();
    }
  }


  private buildLexicalReindexBatches(files: readonly TFile[]): TFile[][] {
    return this.buildFileBatches(files, this.getLexicalReindexBatchLimit());
  }

  private buildFileBatches(
    files: readonly TFile[],
    limit: FileBatchLimit,
  ): TFile[][] {
    const batches: TFile[][] = [];
    let currentBatch: TFile[] = [];
    let currentBatchBytes = 0;
    const maxFilesPerBatch = Math.max(1, limit.maxFiles);
    const maxBytesPerBatch = Math.max(1, limit.maxBytes);

    for (const file of files) {
      const fileBytes = Math.max(0, file.stat.size ?? 0);
      const wouldExceedFileLimit = currentBatch.length >= maxFilesPerBatch;
      const wouldExceedByteLimit =
        currentBatch.length > 0 &&
        currentBatchBytes + fileBytes > maxBytesPerBatch;

      if (wouldExceedFileLimit || wouldExceedByteLimit) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchBytes = 0;
      }

      currentBatch.push(file);
      currentBatchBytes += fileBytes;

      if (
        currentBatch.length >= maxFilesPerBatch ||
        (fileBytes > maxBytesPerBatch && currentBatch.length === 1)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchBytes = 0;
      }
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  }

  private getLexicalReindexBatchLimit(): FileBatchLimit {
    return {
      maxFiles: DataManager.LEXICAL_REINDEX_BATCH_SIZE,
      maxBytes: DataManager.LEXICAL_REINDEX_MAX_BYTES,
    };
  }
  private buildCurrentLexicalIndexedFileRefs(): BaseIndexedFileRef[] {
    return this.dataProvider.allFilesToBeIndexed().map((file) => ({
      docRef: this.lexicalIndexedFileRefsByPath.get(file.path)?.docRef,
      path: file.path,
      generation: file.stat.mtime,
      size: file.stat.size,
    }));
  }

  private async findLexicalStartupFingerprintDriftPaths(): Promise<Set<string>> {
    await this.ensureLexicalIndexedFileRefsLoaded();
    const registryByPath = new Map(
      (await this.listLexicalDocRegistryEntries()).map((entry) => [entry.path, entry]),
    );
    const candidates: TFile[] = [];
    const driftPaths = new Set<string>();

    for (const file of this.dataProvider.allFilesToBeIndexed()) {
      const indexedRef = this.lexicalIndexedFileRefsByPath.get(file.path);
      if (!indexedRef) {
        continue;
      }
      if (
        file.stat.mtime !== indexedRef.generation ||
        (indexedRef.size !== undefined && file.stat.size !== indexedRef.size)
      ) {
        continue;
      }
      const fingerprint = registryByPath.get(file.path)?.contentFingerprint;
      if (!fingerprint) {
        driftPaths.add(file.path);
        continue;
      }
      candidates.push(file);
    }

    const freshTexts = await this.fileSnapshotStore.readFreshCurrentTexts(candidates);
    for (const file of candidates) {
      const currentText = freshTexts.get(file.path);
      const indexedFingerprint = registryByPath.get(file.path)?.contentFingerprint;
      if (
        currentText !== undefined &&
        indexedFingerprint !== undefined &&
        hashStableText(currentText) !== indexedFingerprint
      ) {
        driftPaths.add(file.path);
      }
    }
    return driftPaths;
  }

  private mergeFingerprintDriftIntoRecoveryPlan(
    plan: PersistentFileIndexRecoveryPlan | null,
  ): PersistentFileIndexRecoveryPlan | null {
    if (
      plan == null ||
      plan.status === "needs_full_rebuild" ||
      this.lexicalStartupFingerprintDriftPaths.size === 0
    ) {
      return plan;
    }
    const docsToUpdate = new Set(plan.docsToUpdate);
    for (const path of this.lexicalStartupFingerprintDriftPaths) {
      docsToUpdate.add(path);
    }
    return {
      ...plan,
      status: "needs_heal",
      reason: "vault_drift",
      docsToUpdate: [...docsToUpdate],
    };
  }

  private async applyLexicalPersistentRecoveryPlan(
    plan: PersistentFileIndexRecoveryPlan,
  ): Promise<void> {
    const currentFiles = new Map<string, TFile>(
      this.dataProvider.allFilesToBeIndexed().map((file) => [file.path, file]),
    );
    const dirtyPaths = new Set<string>();
    const deletePaths = new Set<string>(plan.docsToDelete);
    const upsertPaths = new Set<string>([
      ...plan.docsToAdd,
      ...plan.docsToUpdate,
    ]);

    for (const move of plan.docsToMove) {
      const file = currentFiles.get(move.newPath);
      dirtyPaths.add(move.oldPath);
      dirtyPaths.add(move.newPath);
      if (!file) {
        deletePaths.add(move.oldPath);
        continue;
      }
      const moved = await this.commitMovedLexicalFileState(
        move.oldPath,
        file,
        file.stat.mtime,
      );
      if (!moved) {
        deletePaths.add(move.oldPath);
        upsertPaths.add(move.newPath);
      }
    }

    const deleteList = [...deletePaths];
    if (deleteList.length > 0) {
      logger.trace(`lexical recovery docs to delete: ${deleteList.length}`);
      for (const path of deleteList) {
        dirtyPaths.add(path);
      }
    }

    const upsertFiles = [...upsertPaths].flatMap((path) => {
      const file = currentFiles.get(path);
      return file ? [file] : [];
    });
    logger.trace(`lexical recovery docs to upsert: ${upsertFiles.length}`);
    const preparedUpsert = await this.prepareLexicalDocuments(upsertFiles);
    if (preparedUpsert.indexedFiles.length > 0) {
      await this.commitIndexedLexicalFiles(preparedUpsert.indexedFiles);
    }
    const overlayAddResult =
      await this.applyPersistentLexicalRecoveryChanges(
        deleteList,
        upsertFiles,
        preparedUpsert.documents,
        preparedUpsert.failures,
      );
    if (!overlayAddResult) {
      await this.deleteDocuments(deleteList);
    }
    if (deleteList.length > 0) {
      await this.fileSnapshotStore.removeFiles(deleteList);
      await this.deleteLexicalIndexedFileRefs(deleteList);
      this.clearLexicalIndexFailures(deleteList);
    }
    const addResult =
      overlayAddResult ??
      (await this.addPreparedLexicalDocuments(upsertFiles, preparedUpsert));
    const failedPaths = new Set(
      addResult.failures.map((failure) => failure.file.path),
    );
    await this.saveLexicalIndexedFileRefs(
      Array.from(currentFiles.values()).filter(
        (file) => !failedPaths.has(file.path),
      ),
    );
    this.clearLexicalIndexFailures(
      addResult.indexedFiles.map((file) => file.path),
    );
    if (addResult.failures.length > 0) {
      this.addLexicalIndexFailures(addResult.failures);
    }
    if (deleteList.length > 0 || addResult.indexedFiles.length > 0 || dirtyPaths.size > 0) {
      await this.markLexicalSnapshotDirty([
        ...dirtyPaths,
        ...addResult.indexedFiles.map((file) => file.path),
      ]);
    }
  }

  private async addPreparedLexicalDocuments(
    files: readonly TFile[],
    prepared: PreparedLexicalDocumentsResult,
  ): Promise<LexicalAddDocumentsResult> {
    if (prepared.documents.length > 0) {
      await this.lexicalEngine.addDocuments(
        await this.attachLexicalDocRefs(prepared.documents),
      );
    }
    return {
      indexedFiles: prepared.indexedFiles,
      failures: prepared.failures,
    };
  }

  private async updateLexicalIndexedFileRefsByMtime() {
    const currFiles = new Map<string, TFile>(
      this.dataProvider.allFilesToBeIndexed().map((file) => [file.path, file]),
    );
    const previousIndexedFileRefsList =
      await this.database.getLexicalIndexedFileRefs();
    const previousIndexedFileRefs = new Map<string, BaseIndexedFileRef>(
      previousIndexedFileRefsList?.map((ref) => [ref.path, ref]),
    );
    const previousDocRegistryEntries = new Map<string, DocRegistryRow>(
      (await this.listLexicalDocRegistryEntries()).map((row) => [row.path, row]),
    );
    const docsToAdd: TFile[] = [];
    const docsToDelete: string[] = [];

    for (const [path, file] of currFiles) {
      const previousIndexedFileRef = previousIndexedFileRefs.get(path);
      if (!previousIndexedFileRef) {
        docsToAdd.push(file);
      } else if (
        this.hasIndexedFileRefChanged(file, previousIndexedFileRef) ||
        this.lexicalStartupFingerprintDriftPaths.has(file.path)
      ) {
        docsToDelete.push(file.path);
        docsToAdd.push(file);
      }
    }
    for (const prevPath of previousIndexedFileRefs.keys()) {
      if (!currFiles.has(prevPath)) docsToDelete.push(prevPath);
    }

    const lexicalStartupMovePlan = await this.planLexicalStartupMoves(
      currFiles,
      docsToAdd,
      docsToDelete,
      previousIndexedFileRefs,
      previousDocRegistryEntries,
    );
    const pendingAddFiles = new Map<string, TFile>(
      lexicalStartupMovePlan.docsToAdd.map((file) => [file.path, file]),
    );
    const pendingDeletePaths = new Set<string>(lexicalStartupMovePlan.docsToDelete);

    for (const move of lexicalStartupMovePlan.docsToMove) {
      const moved = await this.commitMovedLexicalFileState(
        move.oldPath,
        move.file,
        move.file.stat.mtime,
      );
      if (!moved) {
        pendingDeletePaths.add(move.oldPath);
        pendingAddFiles.set(move.file.path, move.file);
      }
    }

    const deleteList = [...pendingDeletePaths];
    logger.trace(`docs to move: ${lexicalStartupMovePlan.docsToMove.length}`);
    logger.trace(`docs to delete: ${deleteList.length}`);
    logger.trace(`docs to add: ${pendingAddFiles.size}`);
    const pendingAddFileList = [...pendingAddFiles.values()];
    const preparedAdd = await this.prepareLexicalDocuments(pendingAddFileList);
    const overlayAddResult = await this.applyPersistentLexicalRecoveryChanges(
      deleteList,
      pendingAddFileList,
      preparedAdd.documents,
      preparedAdd.failures,
    );
    if (!overlayAddResult) {
      await this.deleteDocuments(deleteList);
    }
    await this.fileSnapshotStore.removeFiles(deleteList);
    const addResult =
      overlayAddResult ??
      (await this.addPreparedLexicalDocuments(pendingAddFileList, preparedAdd));
    await this.commitIndexedLexicalFiles(addResult.indexedFiles);
    const failedPaths = new Set(
      addResult.failures.map((failure) => failure.file.path),
    );
    await this.saveLexicalIndexedFileRefs(
      Array.from(currFiles.values()).filter(
        (file) => !failedPaths.has(file.path),
      ),
    );
    if (deleteList.length > 0 || addResult.indexedFiles.length > 0) {
      await this.markLexicalSnapshotDirty([
        ...deleteList,
        ...addResult.indexedFiles.map((file) => file.path),
      ]);
    }
    this.clearLexicalIndexFailures(deleteList);
    this.clearLexicalIndexFailures(
      addResult.indexedFiles.map((file) => file.path),
    );
    if (addResult.failures.length > 0) {
      this.addLexicalIndexFailures(addResult.failures);
    }
  }

  private async planLexicalStartupMoves(
    currentFiles: ReadonlyMap<string, TFile>,
    docsToAdd: readonly TFile[],
    docsToDelete: readonly string[],
    previousIndexedFileRefs: ReadonlyMap<string, BaseIndexedFileRef>,
    previousDocRegistryEntries: ReadonlyMap<string, DocRegistryRow>,
  ): Promise<{
    docsToMove: LexicalStartupMove[];
    docsToAdd: TFile[];
    docsToDelete: string[];
  }> {
    if (docsToAdd.length === 0 || docsToDelete.length === 0) {
      return {
        docsToMove: [],
        docsToAdd: [...docsToAdd],
        docsToDelete: [...docsToDelete],
      };
    }

    const deleteCandidatesByFingerprint = new Map<string, Array<{ path: string }>>();
    const indexedTextRequests: Array<{ path: string; generation?: number }> = [];

    for (const path of docsToDelete) {
      if (currentFiles.has(path)) {
        continue;
      }
      const registryEntry = previousDocRegistryEntries.get(path);
      if (registryEntry?.contentFingerprint) {
        const existing = deleteCandidatesByFingerprint.get(
          registryEntry.contentFingerprint,
        );
        if (existing) {
          existing.push({ path });
        } else {
          deleteCandidatesByFingerprint.set(registryEntry.contentFingerprint, [
            { path },
          ]);
        }
        continue;
      }
      const previousIndexedFileRef = previousIndexedFileRefs.get(path);
      if (!previousIndexedFileRef) {
        continue;
      }
      indexedTextRequests.push({
        path,
        generation: previousIndexedFileRef.generation,
      });
    }

    if (indexedTextRequests.length > 0) {
      const indexedTexts =
        await this.fileSnapshotStore.readIndexedTexts(indexedTextRequests);
      for (const request of indexedTextRequests) {
        if (!indexedTexts.has(request.path)) {
          continue;
        }
        const fingerprint = hashStableText(indexedTexts.get(request.path) ?? "");
        const existing = deleteCandidatesByFingerprint.get(fingerprint);
        if (existing) {
          existing.push({ path: request.path });
        } else {
          deleteCandidatesByFingerprint.set(fingerprint, [{ path: request.path }]);
        }
      }
    }

    const matchedDeletePaths = new Set<string>();
    const docsToMove: LexicalStartupMove[] = [];
    const remainingAdds: TFile[] = [];

    for (const file of docsToAdd) {
      const plainText = await this.safeReadPlainText(file);
      if (plainText === null) {
        remainingAdds.push(file);
        continue;
      }
      const fingerprint = hashStableText(plainText);
      const candidates =
        deleteCandidatesByFingerprint.get(fingerprint)?.filter(
          (candidate) => !matchedDeletePaths.has(candidate.path),
        ) ?? [];
      if (candidates.length !== 1) {
        remainingAdds.push(file);
        continue;
      }
      matchedDeletePaths.add(candidates[0].path);
      docsToMove.push({
        oldPath: candidates[0].path,
        file,
      });
    }

    return {
      docsToMove,
      docsToAdd: remainingAdds,
      docsToDelete: docsToDelete.filter((path) => !matchedDeletePaths.has(path)),
    };
  }

  private async safeReadPlainText(file: TFile): Promise<string | null> {
    try {
      return await this.dataProvider.readPlainText(file);
    } catch (error) {
      logger.debug(
        `lexical startup move detection failed to read ${file.path}:`,
        error,
      );
      return null;
    }
  }

  private async ensureLexicalDocRegistryEntry(entry: {
    path: string;
    generation?: number;
    deleted?: boolean;
    contentFingerprint?: string;
  }): Promise<DocRegistryRow | undefined> {
    const database = this.database as Database & {
      ensureDocRegistryEntry?: (
        entry: {
          path: string;
          generation?: number;
          deleted?: boolean;
          contentFingerprint?: string;
        },
      ) => Promise<DocRegistryRow>;
    };
    if (!database.ensureDocRegistryEntry) {
      return undefined;
    }
    return await database.ensureDocRegistryEntry(entry);
  }

  private async getLexicalDocRegistryEntry(
    path: string,
  ): Promise<DocRegistryRow | undefined> {
    const database = this.database as Database & {
      getDocRegistryEntry?: (path: string) => Promise<DocRegistryRow | undefined>;
    };
    if (!database.getDocRegistryEntry) {
      return undefined;
    }
    return await database.getDocRegistryEntry(path);
  }

  private async ensureLexicalDocRegistryEntries(
    entries: ReadonlyArray<{
      path: string;
      generation?: number;
      deleted?: boolean;
      contentFingerprint?: string;
    }>,
  ): Promise<Map<string, DocRegistryRow>> {
    const database = this.database as Database & {
      ensureDocRegistryEntries?: (
        entries: ReadonlyArray<{
          path: string;
          generation?: number;
          deleted?: boolean;
          contentFingerprint?: string;
        }>,
      ) => Promise<Map<string, DocRegistryRow>>;
    };
    if (!database.ensureDocRegistryEntries) {
      return new Map<string, DocRegistryRow>();
    }
    return await database.ensureDocRegistryEntries(entries);
  }

  private async attachLexicalDocRefs(
    documents: readonly IndexedDocument[],
  ): Promise<IndexedDocument[]> {
    if (documents.length === 0) {
      return [];
    }
    const docRegistryEntries = await this.ensureLexicalDocRegistryEntries(
      documents.map((document) => ({
        path: document.path,
        generation: document.generation,
        deleted: false,
        contentFingerprint:
          typeof document.content === "string"
            ? hashStableText(document.content)
            : undefined,
      })),
    );
    return documents.map((document) => ({
      ...document,
      docRef: docRegistryEntries.get(document.path)?.docRef ?? document.docRef,
    }));
  }

  private async listLexicalDocRegistryEntries(): Promise<DocRegistryRow[]> {
    const database = this.database as Database & {
      listDocRegistryEntries?: () => Promise<DocRegistryRow[]>;
    };
    if (!database.listDocRegistryEntries) {
      return [];
    }
    return await database.listDocRegistryEntries();
  }

  private async moveLexicalDocRegistryPath(
    oldPath: string,
    newPath: string,
    options?: {
      generation?: number;
      contentFingerprint?: string;
    },
  ): Promise<DocRegistryRow | undefined> {
    const fileSnapshotStore = this.fileSnapshotStore as FileSnapshotStore & {
      moveDocRegistryPath?: (
        oldPath: string,
        newPath: string,
        options?: {
          generation?: number;
          contentFingerprint?: string;
        },
      ) => Promise<DocRegistryRow | undefined>;
    };
    if (!fileSnapshotStore.moveDocRegistryPath) {
      return undefined;
    }
    return await fileSnapshotStore.moveDocRegistryPath(oldPath, newPath, options);
  }

  private async saveLexicalIndexedFileRefs(files: TFile[]) {
    const docRegistryEntries = await this.ensureLexicalDocRegistryEntries(
      files.map((file) => ({
        path: file.path,
        generation: file.stat.mtime,
        deleted: false,
      })),
    );
    const updatedIndexedFileRefs = files.map((file) => ({
      docRef: docRegistryEntries.get(file.path)?.docRef,
      path: file.path,
      generation: file.stat.mtime,
      size: file.stat.size,
    }));
    await this.database.setLexicalIndexedFileRefs(updatedIndexedFileRefs);
    await this.reloadLexicalIndexedFileRefs();
    logger.trace(
      `${updatedIndexedFileRefs.length} lexical indexed file refs updated`,
    );
  }

  private notifyLexicalIndexedTextsCommitted(
    files: ReadonlyArray<{
      path: string;
      generation?: number;
    }>,
  ): void {
    const lexicalEngine = this.lexicalEngine as unknown as FileSearchEngine & {
      notifyIndexedTextsCommitted?: (
        files: ReadonlyArray<{
          path: string;
          generation?: number;
        }>,
      ) => void;
    };
    lexicalEngine.notifyIndexedTextsCommitted?.(files);
  }

  private async ensureLexicalIndexedFileRefsLoaded(): Promise<void> {
    if (this.lexicalIndexedFileRefsLoaded) {
      return;
    }
    await this.reloadLexicalIndexedFileRefs();
  }

  private async reloadLexicalIndexedFileRefs(): Promise<void> {
    const refs = (await this.database.getLexicalIndexedFileRefs()) ?? [];
    this.lexicalIndexedFileRefsByPath = new Map(
      refs.map((ref) => [ref.path, ref]),
    );
    this.lexicalIndexedFileRefsLoaded = true;
  }

  private async upsertLexicalIndexedFileRef(
    file: TFile,
    generation = file.stat.mtime,
  ): Promise<void> {
    await this.ensureLexicalIndexedFileRefsLoaded();
    const docRegistryEntry = await this.ensureLexicalDocRegistryEntry({
      path: file.path,
      generation,
      deleted: false,
    });
    const nextRef: BaseIndexedFileRef = {
      docRef: docRegistryEntry?.docRef,
      path: file.path,
      generation,
      size: file.stat.size,
    };
    await this.database.putLexicalIndexedFileRef(nextRef);
    this.lexicalIndexedFileRefsByPath.set(file.path, nextRef);
  }

  private async deleteLexicalIndexedFileRefs(
    paths: readonly string[],
  ): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    await this.ensureLexicalIndexedFileRefsLoaded();
    await this.database.deleteLexicalIndexedFileRefs(paths);
    for (const path of paths) {
      this.lexicalIndexedFileRefsByPath.delete(path);
    }
  }

  private hasIndexedFileRefChanged(
    file: TFile,
    indexedFileRef: BaseIndexedFileRef,
  ): boolean {
    if (file.stat.mtime !== indexedFileRef.generation) {
      return true;
    }
    if (indexedFileRef.size === undefined) {
      return false;
    }
    return file.stat.size !== indexedFileRef.size;
  }

  private async runHybridRepairTasks(
    tasks: HybridRepairTask[],
    progressNotice: HybridProgressReporter | null,
    repairedPaths: number,
    failures: HybridIndexFailure[],
    runGeneration = this.hybridRepairGeneration,
  ) {
    if (tasks.length === 0) {
      progressNotice?.update(
        {
          stage: "done",
          totalBytes: 0,
          totalFiles: 0,
          processedBytes: 0,
          processedFiles: 0,
          repairedPaths,
          failedFiles: 0,
          sessionTokens: getHybridProfileMetric("provider_tokens"),
        },
        true,
      );
      return;
    }

    const controller = new AbortController();
    this.hybridRepairAbortController = controller;
    const signal = controller.signal;
    try {
      const batchLimit = this.getHybridIndexBatchLimit();
      const files = tasks
        .map((task) => {
          const file = this.dataProvider.getFileByPath(task.path);
          return file ? { task, file } : null;
        })
        .filter(
          (item): item is { task: HybridRepairTask; file: TFile } =>
            item !== null,
        );
      const taskInspections = await inspectHybridStoredPaths({
        database: this.database,
        paths: files.map((item) => item.task.path),
        existingPaths: new Set(files.map((item) => item.task.path)),
        currentPrecision:
          this.setting.hybrid.vectorCompression === "float16" ? "float16" : "int8",
        batchSize: DataManager.HYBRID_TABLE_SCAN_BATCH_SIZE,
      });
      this.throwIfHybridRepairRunCancelled(runGeneration, signal);
      for (const item of files) {
        this.throwIfHybridRepairRunCancelled(runGeneration, signal);
        const inspection = taskInspections.get(item.task.path);
        if (!inspection || inspection.consistency.repairReasons.length === 0) {
          continue;
        }
        logger.debug(
          `hybrid repair clearing inconsistent local state for ${item.task.path}: ${inspection.consistency.repairReasons.join(", ")}`,
        );
        await this.hybridEngine
          .deleteFile(item.task.path, { persistIndices: false })
          .catch((error) =>
            logger.warn(
              `hybrid repair pre-clean failed for ${item.task.path}:`,
              error,
            ),
          );
      }
      const largeFiles: Array<{ task: HybridRepairTask; file: TFile }> = [];
      const normalFiles: Array<{ task: HybridRepairTask; file: TFile }> = [];
      for (const item of files) {
        const file = item.file;
        if (file.stat.size >= DataManager.HYBRID_LARGE_FILE_BYTES) {
          largeFiles.push(item);
        } else {
          normalFiles.push(item);
        }
      }

      largeFiles.sort(
        (left, right) => right.file.stat.size - left.file.stat.size,
      );
      normalFiles.sort(
        (left, right) => right.file.stat.size - left.file.stat.size,
      );
      logger.debug(
        `hybrid batch tiers: large=${largeFiles.length}, normal=${normalFiles.length}, normalMaxFiles=${batchLimit.maxFiles}, normalMaxBytes=${this.formatBytes(batchLimit.maxBytes)}`,
      );
      let processedBytes = 0;
      let processedFiles = 0;
      let failedFiles = 0;
      let activeFiles = 0;
      const totalBytes = files.reduce(
        (sum, item) => sum + item.file.stat.size,
        0,
      );
      const totalFiles = files.length;
      const updateProgressNotice = (force = false) => {
        progressNotice?.update({
          stage: "index",
          totalBytes,
          totalFiles,
          processedBytes,
          processedFiles,
          activeFiles,
          repairedPaths,
          failedFiles,
          sessionTokens: getHybridProfileMetric("provider_tokens"),
        }, force);
      };
      updateProgressNotice(true);

      await runWeightedTasks(
        [...largeFiles, ...normalFiles],
        {
          maxConcurrent: batchLimit.maxFiles,
          maxWeight: batchLimit.maxBytes,
          getWeight: (item) => item.file.stat.size,
          isExclusive: (item) =>
            item.file.stat.size >= DataManager.HYBRID_LARGE_FILE_BYTES,
        },
        async (item) => {
          this.throwIfHybridRepairRunCancelled(runGeneration, signal);
          activeFiles += 1;
          updateProgressNotice(true);
          try {
            const failure = await this.runHybridRepairTask(
              item.task,
              item.file,
              signal,
              runGeneration,
            );
            this.throwIfHybridRepairRunCancelled(runGeneration, signal);
            if (failure) {
              failures.push(failure);
            }
            processedBytes += item.file.stat.size;
            processedFiles += 1;
            if (failure) {
              failedFiles += 1;
            }
          } finally {
            activeFiles = Math.max(0, activeFiles - 1);
            updateProgressNotice(true);
          }
        },
      );
    } finally {
      if (this.hybridRepairAbortController === controller) {
        this.hybridRepairAbortController = null;
      }
    }
  }

  private async runHybridRepairTask(
    task: HybridRepairTask,
    file: TFile,
    signal?: AbortSignal,
    runGeneration = this.hybridRepairGeneration,
  ): Promise<HybridIndexFailure | null> {
    this.hybridRepairInFlightPaths.add(task.path);
    this.notifyHybridRuntimeStatusChanged();
    logger.debug(
      `hybrid repair task ${task.mode} for ${task.path} (${task.reason})`,
    );
    try {
      this.throwIfHybridRepairRunCancelled(runGeneration, signal);
      if (
        !this.dataProvider.isIndexable(file) ||
        !this.hybridEngine.isEnabled() ||
        !this.hybridEngine.shouldIndexPath(task.path)
      ) {
        await this.clearFailedHybridEmbedding(task.path);
        await this.hybridEngine
          .deleteFile(task.path)
          .catch((error) =>
            logger.warn(`hybrid repair delete failed for ${task.path}:`, error),
          );
        return null;
      }

      if (
        task.sourceGeneration !== undefined &&
        file.stat.mtime > task.sourceGeneration
      ) {
        logger.debug(
          `skip stale hybrid repair task for ${task.path}: taskGeneration=${task.sourceGeneration}, currentGeneration=${file.stat.mtime}`,
        );
        this.enqueueHybridRepair({
          path: task.path,
          mode: task.mode,
          reason: "runtime-generation-advanced",
          sourceGeneration: file.stat.mtime,
        });
        return null;
      }

      if (task.mode === "full") {
        const failure = await this.indexHybridFileWithRetry(file, "full", signal);
        if (failure === null) {
          this.notifyHybridRuntimeStatusChanged();
        }
        return failure;
      }

      const eligibleAt = await this.getIncrementalEmbedEligibleAt(task.path);
      if (eligibleAt > Date.now()) {
        logger.debug(
          `hybrid repair deferred embedding for ${task.path} until ${new Date(eligibleAt).toISOString()}`,
        );
        const failure = await this.indexHybridFileStructureOnly(file);
        if (failure) {
          return failure;
        }
        await this.registerDeferredHybridEmbedding(
          task.path,
          task.sourceGeneration ?? file.stat.mtime,
          "incremental",
          eligibleAt,
        );
        this.notifyHybridRuntimeStatusChanged();
        this.enqueueHybridRepair({
          path: task.path,
          mode: "incremental",
          reason: "resume-deferred-embedding",
          eligibleAt,
          sourceGeneration: task.sourceGeneration ?? file.stat.mtime,
        });
        return null;
      }

      const failure = await this.indexHybridFileWithRetry(
        file,
        "incremental",
        signal,
      );
      if (failure === null) {
        this.notifyHybridRuntimeStatusChanged();
      }
      return failure;
    } catch (error) {
      if (this.isHybridAbortError(error)) {
        logger.debug(`hybrid repair cancelled for ${task.path}`);
        return null;
      }
      throw error;
    } finally {
      this.hybridRepairInFlightPaths.delete(task.path);
      this.notifyHybridRuntimeStatusChanged();
    }
  }

  private async indexHybridFileWithRetry(
    file: TFile,
    mode: HybridRepairMode,
    signal?: AbortSignal,
  ): Promise<HybridIndexFailure | null> {
    const fileIndexStart = Date.now();
    const text = await this.dataProvider.readPlainText(file.path);
    const headingOutline = this.dataProvider.getHeadingOutlineForText(
      file,
      text,
    );
    let attempts = 0;
    let lastError: unknown = null;
    try {
      await retryAsync(
        async (attempt) => {
          attempts = attempt;
          await this.hybridEngine.indexFileStrict(
            file.path,
            text,
            file.stat.mtime,
            { persistIndices: false, signal },
            headingOutline,
          );
        },
        {
          maxAttempts: DataManager.HYBRID_INDEX_MAX_RETRIES,
          shouldRetry: (error, attempt) => {
            lastError = error;
            const reason = this.formatHybridIndexError(error);
            const retryable = this.isRetryableHybridIndexError(error);
            logger.warn(
              `hybrid semantic index attempt ${attempt}/${DataManager.HYBRID_INDEX_MAX_RETRIES} failed for ${file.path}: ${reason}`,
            );
            return retryable;
          },
          getDelayMs: (error, attempt) =>
            this.getHybridRetryDelayMs(error, attempt),
        },
      );
      logger.debug(
        `hybrid indexed ${file.path} in ${Date.now() - fileIndexStart} ms after ${attempts} attempt(s)`,
      );
      const indexedRef = await this.fileSnapshotStore.getHybridIndexedFileRef(
        file.path,
      );
      if (
        !indexedRef ||
        indexedRef.generation === undefined ||
        indexedRef.generation !== file.stat.mtime ||
        indexedRef.state !== "ready"
      ) {
        logger.warn(
          `hybrid indexed file ref verification failed immediately after index for ${file.path}: expectedGeneration=${file.stat.mtime}, actualGeneration=${indexedRef?.generation ?? "missing"}, state=${indexedRef?.state ?? "missing"}`,
        );
        throw new Error(
          `Hybrid semantic index did not reach ready state for ${file.path}`,
        );
      } else {
        this.recentlyVerifiedHybridIndexedRefs.set(file.path, {
          generation: indexedRef.generation,
          verifiedAt: Date.now(),
        });
      }
      await this.clearFailedHybridEmbedding(file.path);
      return null;
    } catch (error) {
      lastError = error;
    }

    if (this.isHybridAbortError(lastError)) {
      throw lastError;
    }

    let fallbackIndexed = false;
    let fallbackError: unknown = null;
    try {
      await this.hybridEngine.indexFile(
        file.path,
        text,
        file.stat.mtime,
        headingOutline,
      );
      fallbackIndexed = true;
    } catch (caughtFallbackError) {
      logger.error(
        `hybrid lexical fallback indexing failed for ${file.path}:`,
        caughtFallbackError,
      );
      fallbackError = caughtFallbackError;
    }

    const failureError = fallbackError ?? lastError;
    const failureReason = this.formatHybridFailureReason(
      lastError,
      fallbackError,
    );

    await this.registerFailedHybridEmbedding(
      file.path,
      file.stat.mtime,
      mode,
      failureError,
      failureReason,
    );

    return {
      path: file.path,
      reason: failureReason,
      attempts,
      fallbackIndexed,
    };
  }

  private async indexHybridFileStructureOnly(
    file: TFile,
  ): Promise<HybridIndexFailure | null> {
    try {
      const text = await this.dataProvider.readPlainText(file.path);
      const headingOutline = this.dataProvider.getHeadingOutlineForText(
        file,
        text,
      );
      await this.hybridEngine.indexFileWithoutEmbedding(
        file.path,
        text,
        file.stat.mtime,
        { persistIndices: false },
        headingOutline,
      );
      const indexedRef = await this.fileSnapshotStore.getHybridIndexedFileRef(
        file.path,
      );
      if (
        !indexedRef ||
        indexedRef.generation === undefined ||
        indexedRef.generation !== file.stat.mtime
      ) {
        logger.warn(
          `hybrid structure-only ref verification failed for ${file.path}: expectedGeneration=${file.stat.mtime}, actualGeneration=${indexedRef?.generation ?? "missing"}, state=${indexedRef?.state ?? "missing"}`,
        );
      } else {
        this.recentlyVerifiedHybridIndexedRefs.set(file.path, {
          generation: indexedRef.generation,
          verifiedAt: Date.now(),
        });
      }
      return null;
    } catch (error) {
      return {
        path: file.path,
        reason: this.formatHybridIndexError(error),
        attempts: 1,
        fallbackIndexed: false,
      };
    }
  }

  private async getIncrementalEmbedEligibleAt(
    filePath: string,
  ): Promise<number> {
    const ref = await this.fileSnapshotStore.getHybridIndexedFileRef(filePath);
    const lastIncrementalEmbedAt = ref?.lastIncrementalEmbedAt ?? 0;
    if (lastIncrementalEmbedAt <= 0) {
      return 0;
    }
    return lastIncrementalEmbedAt + this.getMinIncrementalEmbedIntervalMs();
  }

  private getMinIncrementalEmbedIntervalMs(): number {
    const configured = this.setting.hybrid.minIncrementalEmbedIntervalSec ?? 60;
    return Math.max(0, configured) * 1000;
  }

  private getFailedEmbeddingRetryIntervalMs(): number {
    const configured =
      this.setting.hybrid.failedEmbeddingRetryIntervalMin ?? 10;
    return Math.max(1, configured) * 60_000;
  }

  private canRetryHybridEmbeddingPath(path: string): boolean {
    const file = this.dataProvider.getFileByPath(path);
    return (
      file !== null &&
      this.dataProvider.isIndexable(file) &&
      this.hybridEngine.isEnabled() &&
      this.hybridEngine.shouldIndexPath(file.path)
    );
  }

  getLexicalBootstrapState(): SearchBootstrapState {
    return this.lexicalBootstrapState;
  }

  getHybridBootstrapState(): SearchBootstrapState {
    return this.hybridBootstrapState;
  }

  getSearchBootstrapMetrics(): SearchBootstrapMetrics | null {
    if (!this.searchBootstrapMetrics) {
      return null;
    }
    return {
      ...this.searchBootstrapMetrics,
      lexical: { ...this.searchBootstrapMetrics.lexical },
      hybrid: { ...this.searchBootstrapMetrics.hybrid },
    };
  }

  async showDevStorageAndRuntimeStats(): Promise<void> {
    if (!isDevEnvironment) {
      return;
    }
    await this.noticeDevStorageStats();
  }

  async showDevHanDiagnostics(): Promise<void> {
    if (!isDevEnvironment) {
      return;
    }
    await this.noticeDevStorageStats();
  }

  getLexicalAvailabilityState(): LexicalAvailabilityState {
    return buildLexicalAvailabilityState(this.lexicalBootstrapState);
  }

  getHybridAvailabilityState(): HybridAvailabilityState {
    return buildHybridAvailabilityState({
      enabled: this.hybridEngine.isEnabled(),
      bootstrap: this.hybridBootstrapState,
      runtimeGateOpen: this.hybridRuntimeQueryGate === "open",
      canServeQuery: this.hybridEngine.canServeQuery(),
      canSearch: this.hybridEngine.canSearch(),
      hasFailures: this.hybridRecoveryCoordinator.hasFailures(),
      hasIncompleteEmbeddings: this.hasIncompleteHybridEmbeddings(),
    });
  }

  private setHybridRuntimeQueryGate(
    state: HybridRuntimeQueryGateState,
  ): void {
    this.hybridRuntimeQueryGate = state;
  }

  private blockHybridRuntimeQueryGate(): void {
    this.setHybridRuntimeQueryGate("blocked");
  }

  private syncHybridRuntimeQueryGateFromEngine(): void {
    this.setHybridRuntimeQueryGate(
      this.hybridEngine.canServeQuery() ? "open" : "blocked",
    );
  }

  private setLexicalBootstrapState(state: SearchBootstrapState): void {
    this.lexicalBootstrapState = state;
  }

  private setHybridBootstrapState(state: SearchBootstrapState): void {
    this.hybridBootstrapState = state;
  }

  private createSearchBootstrapComponentMetrics(): SearchBootstrapComponentMetrics {
    return {
      restoreStartedAt: null,
      restoreCompletedAt: null,
      healStartedAt: null,
      healCompletedAt: null,
      restoreMs: null,
      healMs: null,
    };
  }

  private getSearchBootstrapComponentMetrics(
    component: SearchBootstrapComponent,
  ): SearchBootstrapComponentMetrics | null {
    const metrics = this.searchBootstrapMetrics;
    if (!metrics) {
      return null;
    }
    return component === "lexical" ? metrics.lexical : metrics.hybrid;
  }

  private beginSearchBootstrapRun(): void {
    this.searchBootstrapMetrics = {
      startedAt: Date.now(),
      searchableAt: null,
      commitStartedAt: null,
      commitCompletedAt: null,
      searchableMs: null,
      commitMs: null,
      commitPending: false,
      commitFailed: false,
      lexical: this.createSearchBootstrapComponentMetrics(),
      hybrid: this.createSearchBootstrapComponentMetrics(),
    };
    this.setLexicalBootstrapState("blocked");
    this.setHybridBootstrapState("blocked");
  }

  private markSearchBootstrapPhaseStarted(
    component: SearchBootstrapComponent,
    phase: SearchBootstrapPhase,
  ): void {
    const metrics = this.getSearchBootstrapComponentMetrics(component);
    if (!metrics) {
      return;
    }
    if (phase === "restore") {
      metrics.restoreStartedAt = Date.now();
      return;
    }
    metrics.healStartedAt = Date.now();
  }

  private markSearchBootstrapPhaseCompleted(
    component: SearchBootstrapComponent | "commit",
    phase: SearchBootstrapPhase | "commit",
  ): void {
    const metrics = this.searchBootstrapMetrics;
    if (!metrics) {
      return;
    }
    const now = Date.now();
    if (component === "commit" || phase === "commit") {
      const phaseStart =
        metrics.commitStartedAt ?? metrics.searchableAt ?? metrics.startedAt;
      metrics.commitCompletedAt = now;
      metrics.commitMs = now - phaseStart;
      metrics.commitPending = false;
      return;
    }

    const componentMetrics = this.getSearchBootstrapComponentMetrics(component);
    if (!componentMetrics) {
      return;
    }
    if (phase === "restore") {
      componentMetrics.restoreCompletedAt = now;
      const phaseStart = componentMetrics.restoreStartedAt ?? metrics.startedAt;
      componentMetrics.restoreMs = now - phaseStart;
      return;
    }

    componentMetrics.healCompletedAt = now;
    const phaseStart =
      componentMetrics.healStartedAt ??
      componentMetrics.restoreCompletedAt ??
      componentMetrics.restoreStartedAt ??
      metrics.startedAt;
    componentMetrics.healMs = now - phaseStart;
  }

  private markSearchBootstrapSearchable(): void {
    const metrics = this.searchBootstrapMetrics;
    const searchableAt = Date.now();
    if (metrics) {
      metrics.searchableAt = searchableAt;
      metrics.searchableMs = searchableAt - metrics.startedAt;
    }
    logger.info(
      `[clever-search] search bootstrap searchable in ${metrics?.searchableMs ?? 0} ms` +
        ` (lexical restore ${metrics?.lexical.restoreMs ?? 0} ms, lexical heal ${metrics?.lexical.healMs ?? 0} ms, ` +
        `hybrid restore ${metrics?.hybrid.restoreMs ?? 0} ms, hybrid heal ${metrics?.hybrid.healMs ?? 0} ms)`,
    );
  }

  private failSearchBootstrapRun(): void {
    if (!this.searchBootstrapMetrics) {
      return;
    }
    this.searchBootstrapMetrics.searchableAt = null;
    this.searchBootstrapMetrics.searchableMs = null;
    this.searchBootstrapMetrics.commitPending = false;
  }

  private kickOffSearchBootstrapCommit(): void {
    const metrics = this.searchBootstrapMetrics;
    if (metrics) {
      metrics.commitPending = true;
      metrics.commitFailed = false;
      metrics.commitStartedAt = Date.now();
    }

    if (!this.shouldForceRefresh) {
      this.ensureInVaultSearchFlushListener();
    }

    this.notifyHybridRuntimeStatusChanged();

    const task = this.commitSearchBootstrapRun()
      .then(async () => {
        this.markSearchBootstrapPhaseCompleted("commit", "commit");
        try {
          await this.logStartupLexicalMemorySummary();
        } catch (error) {
          logger.warn(
            "[clever-search] failed to log startup lexical memory summary:",
            error,
          );
        }
        if (isDevEnvironment) {
          const commitMs = this.searchBootstrapMetrics?.commitMs ?? 0;
          logger.info(
            `[clever-search] search bootstrap commit finished in ${commitMs} ms`,
          );
        }
      })
      .catch((error) => {
        logger.warn("[clever-search] search bootstrap commit failed:", error);
        if (this.lexicalBootstrapState !== "searchable") {
          this.setLexicalBootstrapState("failed");
        }
        if (this.searchBootstrapMetrics) {
          this.searchBootstrapMetrics.commitPending = false;
          this.searchBootstrapMetrics.commitFailed = true;
        }
      })
      .finally(() => {
        if (this.searchBootstrapCommitTask === task) {
          this.searchBootstrapCommitTask = null;
        }
      });
    this.searchBootstrapCommitTask = task;
  }

  private async commitSearchBootstrapRun(): Promise<void> {
    await this.commitLexicalBootstrapPlan();
    this.setLexicalBootstrapState("searchable");
    this.markSearchBootstrapSearchable();
    if (this.hybridEngine.isEnabled()) {
      await this.hybridEngine.persistIndicesForBatch();
    }
  }

  private getHybridIndexConcurrency(): number {
    return this.getHybridIndexBatchLimit().maxFiles;
  }

  private getHybridIndexBatchLimit(): FileBatchLimit {
    const configured = Math.max(
      1,
      Math.round(this.setting.hybrid.indexConcurrency ?? 3),
    );
    if (
      this.setting.hybrid.embeddingProvider === "openai"
    ) {
      return {
        maxFiles: Math.min(
          DataManager.HYBRID_OPENAI_INDEX_CONCURRENCY_MAX,
          Math.max(
            configured,
            DataManager.HYBRID_OPENAI_INDEX_CONCURRENCY_FLOOR,
          ),
        ),
        maxBytes: DataManager.HYBRID_OPENAI_IN_FLIGHT_BYTES_BUDGET,
      };
    }
    return {
      maxFiles: Math.min(
        DataManager.HYBRID_QWEN_INDEX_CONCURRENCY_MAX,
        Math.max(configured, DataManager.HYBRID_QWEN_INDEX_CONCURRENCY_FLOOR),
      ),
      maxBytes: DataManager.HYBRID_QWEN_IN_FLIGHT_BYTES_BUDGET,
    };
  }

  private getHybridRetryDelayMs(error: unknown, attempt: number): number {
    if (!(error instanceof Error)) {
      return DataManager.HYBRID_INDEX_RETRY_DELAY_MS * attempt;
    }
    const message = `${error.name}: ${error.message}`.toLowerCase();
    if (message.includes("429")) {
      return 4_000 * attempt;
    }
    if (
      message.includes("408") ||
      message.includes("425") ||
      message.includes("timeout")
    ) {
      return 2_500 * attempt;
    }
    if (
      message.includes("500") ||
      message.includes("502") ||
      message.includes("503") ||
      message.includes("504")
    ) {
      return 3_000 * attempt;
    }
    return DataManager.HYBRID_INDEX_RETRY_DELAY_MS * attempt;
  }

  private async clearFailedHybridEmbedding(path: string): Promise<void> {
    await this.hybridRecoveryCoordinator.clearPath(path);
  }

  private async moveFailedHybridEmbedding(
    oldPath: string,
    newPath: string,
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.movePath(oldPath, newPath);
  }

  private async registerFailedHybridEmbedding(
    path: string,
    targetGeneration: number,
    mode: HybridRepairMode,
    error: unknown,
    reason: string,
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.registerFailure(
      path,
      targetGeneration,
      mode,
      error,
      reason,
    );
    await this.updateHybridDenseRecoveryState(path, {
      denseTargetGeneration: targetGeneration,
      denseState: "failed",
      nextDenseAttemptAt: Date.now() + this.getFailedEmbeddingRetryIntervalMs(),
      denseServeUntil: Date.now() + this.getFailedEmbeddingRetryIntervalMs(),
      denseFailureKind: reason,
    });
  }

  private async registerDeferredHybridEmbedding(
    path: string,
    targetGeneration: number,
    mode: HybridRepairMode,
    nextRetryAt: number | null,
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.registerDeferred(
      path,
      targetGeneration,
      mode,
      nextRetryAt,
    );
    await this.updateHybridDenseRecoveryState(path, {
      denseTargetGeneration: targetGeneration,
      denseState: "pending",
      nextDenseAttemptAt: nextRetryAt ?? undefined,
      denseServeUntil: nextRetryAt ?? undefined,
      denseFailureKind: undefined,
    });
  }

  private async updateHybridDenseRecoveryState(
    path: string,
    patch: Pick<
      DocRegistryRow,
      | "denseTargetGeneration"
      | "denseState"
      | "nextDenseAttemptAt"
      | "denseServeUntil"
      | "denseFailureKind"
    >,
  ): Promise<void> {
    const row = await this.database.getDocRegistryEntry(path);
    if (row == null) {
      return;
    }
    await this.database.db.docRegistry.put({
      ...row,
      ...patch,
      updatedAt: Date.now(),
    });
  }

  private async deleteHybridFileAndRefreshRuntimeStatus(
    path: string,
  ): Promise<void> {
    await this.hybridEngine.deleteFile(path);
    this.notifyHybridRuntimeStatusChanged();
  }

  private notifyHybridRuntimeStatusChanged(): void {
    eventBus.emit(EventEnum.HYBRID_RUNTIME_STATUS_CHANGED);
  }

  private ensureInVaultSearchFlushListener(): void {
    if (this.inVaultSearchFlushCallback) {
      return;
    }
    this.inVaultSearchFlushCallback = () => this.flushPendingDocOperations();
    eventBus.on(EventEnum.IN_VAULT_SEARCH, this.inVaultSearchFlushCallback);
  }

  private removeInVaultSearchFlushListener(): void {
    if (!this.inVaultSearchFlushCallback) {
      return;
    }
    eventBus.off(EventEnum.IN_VAULT_SEARCH, this.inVaultSearchFlushCallback);
    this.inVaultSearchFlushCallback = null;
  }

  private async enqueuePersistedHybridRecoveryStates(
    skipPaths: ReadonlySet<string>,
  ): Promise<void> {
    await this.hybridRecoveryCoordinator.enqueuePersistedStartupRepairs(
      skipPaths,
    );
  }
  private createHybridIndexProgressNotice(
    docsToAdd: TFile[],
    repairedPaths: number,
  ): HybridIndexProgressNotice | null {
    if (!isDevEnvironment || (docsToAdd.length === 0 && repairedPaths === 0)) {
      return null;
    }
    const progressNotice = new HybridIndexProgressNotice((notice) => {
      this.activeHybridProgressNotices.delete(notice);
    });
    this.activeHybridProgressNotices.add(progressNotice);
    if (repairedPaths > 0) {
      progressNotice.update(
        {
          stage: "repair",
          totalBytes: docsToAdd.reduce((sum, file) => sum + file.stat.size, 0),
          totalFiles: docsToAdd.length,
          processedBytes: 0,
          processedFiles: 0,
          repairedPaths,
          failedFiles: 0,
          sessionTokens: getHybridProfileMetric("provider_tokens"),
        },
        true,
      );
    }
    return progressNotice;
  }

  private async repairHybridStoredState(
    currFiles: Map<string, TFile>,
  ): Promise<HybridStorageRepairReport> {
    const gcMetrics = await runHybridStorageGc(this.database, {
      reason: "startup-hybrid-storage-gc",
    });
    if (
      gcMetrics.chunksRemoved > 0 ||
      gcMetrics.vectorsRemoved > 0 ||
      gcMetrics.indexedRefsRemoved > 0 ||
      gcMetrics.snapshotsRemoved > 0 ||
      gcMetrics.shadowsRemoved > 0
    ) {
      logger.debug(
        `purged stale Hybrid artifacts: chunks=${gcMetrics.chunksRemoved}, vectors=${gcMetrics.vectorsRemoved}, refs=${gcMetrics.indexedRefsRemoved}, snapshots=${gcMetrics.snapshotsRemoved}, shadows=${gcMetrics.shadowsRemoved}, hnswDirty=${gcMetrics.hnswMarkedDirty}`,
      );
    }
    const summaries = await collectHybridStoredPathSummaries({
      database: this.database,
      batchSize: DataManager.HYBRID_TABLE_SCAN_BATCH_SIZE,
    });
    const previousIndexedFileRefs = new Map<string, HybridIndexedFileRef>();
    const previousDocRegistryEntries = new Map<string, DocRegistryRow>(
      (await this.database.listDocRegistryEntries()).map((row) => [row.path, row]),
    );
    const repairedPaths = new Set<string>();
    const cleanupCandidatePaths = new Set<string>();
    const cleanedPaths = new Set<string>();
    const reindexedPaths = new Set<string>();

    for (const [path, summary] of summaries) {
      const existsNow = currFiles.has(path);
      const indexedFileRef = summary.indexedFileRef;
      if (indexedFileRef) {
        previousIndexedFileRefs.set(path, indexedFileRef);
      }
      const { consistency } = buildHybridStoredPathInspection({
        summary,
        existsInVault: existsNow,
        currentPrecision:
          this.setting.hybrid.vectorCompression === "float16" ? "float16" : "int8",
      });
      if (consistency.repairReasons.length === 0) {
        if (consistency.cleanupReasons.length > 0) {
          cleanupCandidatePaths.add(path);
        }
        continue;
      }

      repairedPaths.add(path);
      if (existsNow) {
        reindexedPaths.add(path);
      }
    }

    for (const path of cleanupCandidatePaths) {
      try {
        await this.hybridEngine.deleteDenseArtifactsForFile(path, {
          persistIndices: false,
        });
        cleanedPaths.add(path);
      } catch (error) {
        logger.warn(`hybrid self-healing dense cleanup failed for ${path}:`, error);
      }
    }

    if (repairedPaths.size === 0) {
      return {
        repairedPaths: [],
        cleanedPaths: Array.from(cleanedPaths),
        reindexedPaths: Array.from(reindexedPaths),
        previousIndexedFileRefs,
        previousDocRegistryEntries,
      };
    }

    const repairedPathList = Array.from(repairedPaths);
    console.groupCollapsed(
      `[clever-search] Hybrid startup self-healing (${repairedPathList.length} paths)`,
    );
    console.table(
      repairedPathList.map((path) => ({
        path,
        inVault: currFiles.has(path),
        hasChunks: (summaries.get(path)?.chunkCount ?? 0) > 0,
        hasCurrentSnapshot:
          summaries.get(path)?.currentSnapshotGeneration !== undefined,
        hasShadowSnapshot:
          summaries.get(path)?.shadowSnapshotGeneration !== undefined,
        hasVector: summaries.get(path)?.vectorInfo !== undefined,
        hasIndexedFileRef: summaries.get(path)?.indexedFileRef !== undefined,
        indexedFileState:
          normalizeHybridIndexedFileState(
            summaries.get(path)?.indexedFileRef,
            summaries.get(path)?.vectorInfo !== undefined,
          ) ?? "-",
        chunkCount: summaries.get(path)?.chunkCount ?? 0,
        indexedFileRefChunkCount:
          summaries.get(path)?.indexedFileRef?.chunkCount ?? "-",
        vectorChunkCount: summaries.get(path)?.vectorInfo?.chunkCount ?? "-",
        vectorPrecision: summaries.get(path)?.vectorInfo?.precision ?? "-",
      })),
    );
    console.groupEnd();

    for (const path of repairedPathList) {
      await this.hybridEngine
        .deleteFile(path, { persistIndices: false })
        .catch((error) =>
          logger.warn(`hybrid self-healing delete failed for ${path}:`, error),
        );
    }

    return {
      repairedPaths: repairedPathList,
      cleanedPaths: Array.from(cleanedPaths),
      reindexedPaths: Array.from(reindexedPaths),
      previousIndexedFileRefs,
      previousDocRegistryEntries,
    };
  }

  private isRetryableHybridIndexError(error: unknown): boolean {
    if (
      error instanceof NoApiKeyError ||
      error instanceof WeeklyTokenLimitExceededError ||
      error instanceof HybridDisabledError
    ) {
      return false;
    }

    if (!(error instanceof Error)) {
      return false;
    }

    const message = `${error.name}: ${error.message}`.toLowerCase();
    if (
      message.includes("insufficient_quota") ||
      message.includes("quota") ||
      message.includes("weekly token limit exceeded")
    ) {
      return false;
    }

    const statusMatch = message.match(/embedding api error (\d{3})/);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      if (
        status === 408 ||
        status === 409 ||
        status === 425 ||
        status === 429
      ) {
        return true;
      }
      if (status >= 500) {
        return true;
      }
      return false;
    }

    return (
      error.name === "TypeError" ||
      message.includes("failed to fetch") ||
      message.includes("network") ||
      message.includes("timeout") ||
      message.includes("econn") ||
      message.includes("socket")
    );
  }

  private formatHybridIndexError(error: unknown): string {
    if (error instanceof Error) {
      return `${error.name}: ${error.message}`;
    }
    return String(error);
  }

  private formatHybridFailureReason(
    embeddingError: unknown,
    fallbackError: unknown,
  ): string {
    if (fallbackError !== null && fallbackError !== undefined) {
      const fallbackReason = this.formatHybridIndexError(fallbackError);
      if (embeddingError !== null && embeddingError !== undefined) {
        return `Embedding failed: ${this.formatHybridIndexError(embeddingError)} | lexical fallback failed: ${fallbackReason}`;
      }
      return `lexical fallback failed: ${fallbackReason}`;
    }
    return this.formatHybridIndexError(embeddingError);
  }

  private noticeHybridIndexFailures(failures: HybridIndexFailure[]) {
    if (failures.length === 0) {
      return;
    }

    const failedWithoutFallback = failures.filter(
      (item) => !item.fallbackIndexed,
    ).length;
    const message = this.buildHybridFailureNotice(
      failures.length,
      failedWithoutFallback,
    );
    new MyNotice(message, 12000);

    console.groupCollapsed(
      `[clever-search] Hybrid semantic indexing incomplete (${failures.length} files)`,
    );
    failures.forEach((failure) => {
      console.error(
        `[clever-search] ${failure.path}\nAttempts: ${failure.attempts}\nFallback indexed: ${failure.fallbackIndexed}\nReason: ${failure.reason}`,
      );
    });
    console.groupEnd();
  }

  private buildHybridFailureNotice(
    failureCount: number,
    failedWithoutFallback: number,
  ): string {
    const fallbackText =
      failedWithoutFallback > 0
        ? ` ${failedWithoutFallback} file(s) also failed lexical fallback indexing.`
        : "";
    return `${failureCount} file(s) did not finish semantic embedding indexing after ${DataManager.HYBRID_INDEX_MAX_RETRIES} attempts due to network or quota/token issues.${fallbackText} Press Ctrl+Shift+I to view details in the console.`;
  }

  private async runHybridPreflight(
    currFiles: Map<string, TFile>,
    docsToAdd: TFile[],
    docsToDelete: string[],
    previousIndexedFileRefs?: ReadonlyMap<string, HybridIndexedFileRef>,
  ): Promise<void> {
    if (
      docsToAdd.length === 0 &&
      docsToDelete.length === 0 &&
      !this.shouldForceRefresh
    ) {
      return;
    }

    const report = await this.buildHybridPreflightReport(
      currFiles,
      docsToAdd,
      docsToDelete,
      previousIndexedFileRefs,
    );
    console.groupCollapsed("[clever-search] Hybrid indexing preflight");
    console.table([
      {
        filesToAdd: report.filesToAdd,
        filesToDelete: report.filesToDelete,
        totalSize: this.formatBytes(report.totalBytes),
        largeFiles: report.largeFiles.length,
        largestFile: report.largestFile
          ? `${report.largestFile.path} (${this.formatBytes(report.largestFile.stat.size)})`
          : "-",
        sharedSnapshotSize: this.formatBytes(report.sharedSnapshotBytes),
        currentHybridIndexSize: this.formatBytes(report.currentHybridBytes),
        estimatedHybridIndexSize: this.formatBytes(report.estimatedHybridBytes),
        projectedQuotaUsage:
          report.projectedUsageRatio === null
            ? "n/a"
            : `${(report.projectedUsageRatio * 100).toFixed(1)}%`,
      },
    ]);
    console.groupEnd();

    const shouldNotice =
      this.shouldForceRefresh ||
      report.totalBytes >= DataManager.HYBRID_PRECHECK_NOTICE_BYTES ||
      report.largeFiles.length > 0 ||
      (report.projectedUsageRatio ?? 0) >= DataManager.HYBRID_QUOTA_WARN_RATIO;
    if (!shouldNotice) {
      return;
    }

    new MyNotice(this.buildHybridPreflightNotice(report), 12000);
  }

  private async buildHybridPreflightReport(
    currFiles: Map<string, TFile>,
    docsToAdd: TFile[],
    docsToDelete: string[],
    previousIndexedFileRefs?: ReadonlyMap<string, HybridIndexedFileRef>,
  ): Promise<HybridPreflightReport> {
    const currFileList = Array.from(currFiles.values());
    const totalBytes = currFileList.reduce(
      (sum, file) => sum + file.stat.size,
      0,
    );
    const largeFiles = currFileList.filter(
      (file) => file.stat.size >= DataManager.HYBRID_LARGE_FILE_BYTES,
    );
    const largestFile =
      largeFiles.length > 0
        ? largeFiles.reduce((max, file) =>
            file.stat.size > max.stat.size ? file : max,
          )
        : null;

    const storageUsage = await this.database.estimatePluginStorageUsage();
    const sharedSnapshotBytes = storageUsage.tables
      .filter((item) => item.name === "fileSnapshots")
      .reduce((sum, item) => sum + item.bytes, 0);
    const currentHybridBytes = storageUsage.tables
      .filter(
        (item) =>
          item.name === "hybridChunks" ||
          item.name === "hybridChunkVectors" ||
          item.name === "hybridHnswSmall" ||
          item.name === "hybridIndexedFileRefs" ||
          item.name === "hybridDirtyShadows",
      )
      .reduce((sum, item) => sum + item.bytes, 0);

    const preflightPathByDocRef = new Map(
      (await this.database.listDocRegistryEntries()).map((row) => [row.docRef, row.path] as const),
    );
    const existingHybridRefs =
      previousIndexedFileRefs !== undefined
        ? new Set(previousIndexedFileRefs.keys())
        : new Set(
            (await this.fileSnapshotStore.listHybridIndexedFileRefs())
              .map((ref) => preflightPathByDocRef.get(ref.docRef))
              .filter((path): path is string => path != null),
          );
    const indexedSourceBytes = currFileList
      .filter((file) => existingHybridRefs.has(file.path))
      .reduce((sum, file) => sum + file.stat.size, 0);
    const ratioFromCurrent =
      indexedSourceBytes > 0 && currentHybridBytes > 0
        ? currentHybridBytes / indexedSourceBytes
        : DataManager.HYBRID_STORAGE_RATIO_FALLBACK;
    const estimatedRatio = Math.min(
      DataManager.HYBRID_STORAGE_RATIO_MAX,
      Math.max(DataManager.HYBRID_STORAGE_RATIO_MIN, ratioFromCurrent),
    );
    const estimatedHybridBytes = Math.round(totalBytes * estimatedRatio);

    const storageEstimate = await globalThis.navigator?.storage
      ?.estimate?.()
      .catch(() => null);
    const quotaBytes =
      storageEstimate && typeof storageEstimate.quota === "number"
        ? storageEstimate.quota
        : null;
    const usageBytes =
      storageEstimate && typeof storageEstimate.usage === "number"
        ? storageEstimate.usage
        : null;
    const projectedUsageRatio =
      quotaBytes && usageBytes !== null
        ? Math.min(
            1,
            (usageBytes - currentHybridBytes + estimatedHybridBytes) /
              quotaBytes,
          )
        : null;

    return {
      totalBytes,
      filesToAdd: docsToAdd.length,
      filesToDelete: docsToDelete.length,
      largeFiles,
      largestFile,
      sharedSnapshotBytes,
      estimatedHybridBytes,
      currentHybridBytes,
      projectedUsageRatio,
    };
  }

  private buildHybridPreflightNotice(report: HybridPreflightReport): string {
    const quotaText =
      report.projectedUsageRatio === null
        ? "IndexedDB quota: n/a"
        : `IndexedDB quota usage may reach ${(report.projectedUsageRatio * 100).toFixed(0)}%`;
    const largeFileText =
      report.largeFiles.length > 0
        ? `, ${report.largeFiles.length} large file(s)`
        : "";
    return `Hybrid indexing preflight: ${report.filesToAdd} file(s) to add/update, ${report.filesToDelete} to delete, vault ${this.formatBytes(report.totalBytes)}${largeFileText}, shared snapshots ${this.formatBytes(report.sharedSnapshotBytes)}, current hybrid index ${this.formatBytes(report.currentHybridBytes)}, estimated hybrid index ${this.formatBytes(report.estimatedHybridBytes)}. ${quotaText}. Large files will be indexed serially.`;
  }
  private async noticeDevStorageStats() {
    const { showDevStorageAndRuntimeStats } = await import("./data-manager.dev");
    await showDevStorageAndRuntimeStats(this);
  }

  private sampleJsHeapUsage(): unknown {
    const memory = (
      performance as typeof performance & {
        memory?: {
          usedJSHeapSize?: number;
          totalJSHeapSize?: number;
          jsHeapSizeLimit?: number;
        };
      }
    ).memory;
    if (
      !memory ||
      typeof memory.usedJSHeapSize !== "number" ||
      typeof memory.totalJSHeapSize !== "number" ||
      typeof memory.jsHeapSizeLimit !== "number"
    ) {
      return null;
    }
    return {
      usedBytes: memory.usedJSHeapSize,
      totalBytes: memory.totalJSHeapSize,
      limitBytes: memory.jsHeapSizeLimit,
    };
  }

  private buildStartupLexicalMemorySummaryLines(report: unknown): string[] {
    const {
      buildStartupLexicalMemorySummaryLines,
    } = require("./data-manager.dev") as typeof import("./data-manager.dev");
    return buildStartupLexicalMemorySummaryLines(this, report as never);
  }

  private async logStartupLexicalMemorySummary(): Promise<void> {
    const { logStartupLexicalMemorySummary } = await import("./data-manager.dev");
    await logStartupLexicalMemorySummary(this);
  }

  private async sampleDevJsHeapUsage(): Promise<unknown> {
    const { sampleJsHeapUsage } = await import("./data-manager.dev");
    return sampleJsHeapUsage(this);
  }

  private async summarizeDevLexicalHeapDelta(
    before: unknown,
    after: unknown,
  ): Promise<unknown> {
    const { summarizeLexicalHeapDelta } = await import("./data-manager.dev");
    return summarizeLexicalHeapDelta(this, before, after);
  }

  private formatBytes(bytes: number): string {
    return formatBytesLabel(bytes);
  }
}
