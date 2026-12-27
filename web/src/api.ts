import type {
  AiGenerateMode,
  AiGenerateResponseDto,
  AiImproveResponseDto,
  AiProviderId,
  AiProvidersResponseDto,
  AiTestResponseDto,
  ApiErrorDto,
  CommentGroupBy,
  CommentSort,
  CommentStatus,
  CommentsListDto,
  CopyFromTestResultDto,
  CopyFromTestStatusDto,
  DeleteResultDto,
  EngineStateDto,
  EventDto,
  EventLevel,
  ManualReplyResponseDto,
  MatchType,
  ReelDto,
  ReelSort,
  RuleDto,
  RuleMutationDto,
  SessionDto,
  SettingsDto,
  SyncResultDto,
  ValidationIssueDto,
  VariationMutationDto,
} from '../../src/shared/types.js';

export class ApiError extends Error {
  readonly status: number;
  readonly issues: readonly ValidationIssueDto[];

  constructor(status: number, message: string, issues: readonly ValidationIssueDto[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.issues = issues;
  }
}

/** Fired when the server says the session is missing or expired. */
export const AUTH_EXPIRED_EVENT = 'reply-studio:auth-expired';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !url.startsWith('/auth/')) {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
    const errBody = parsed as Partial<ApiErrorDto> | null;
    const message =
      typeof errBody?.error === 'string' && errBody.error.length > 0
        ? errBody.error
        : `Request failed (HTTP ${String(response.status)})`;
    const issues = Array.isArray(errBody?.issues) ? errBody.issues : [];
    throw new ApiError(response.status, message, issues);
  }

  return parsed as T;
}

export function fieldIssueMap(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError)) {
    return {};
  }
  const map: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path || '_form';
    map[key] = map[key] ? `${map[key]} ${issue.message}` : issue.message;
  }
  return map;
}

export function formatError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.issues.length > 0) {
      return `${error.message}: ${error.issues.map((i) => i.message).join(' ')}`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export const api = {
  getSession: () => requestJson<SessionDto>('/auth/session'),
  login: (password: string) =>
    requestJson<SessionDto>('/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => requestJson<SessionDto>('/auth/logout', { method: 'POST' }),
  getEngineState: () => requestJson<EngineStateDto>('/engine/state'),
  syncNow: () => requestJson<SyncResultDto>('/engine/sync', { method: 'POST' }),
  startEngine: () => requestJson<EngineStateDto>('/engine/start', { method: 'POST' }),
  stopEngine: () => requestJson<EngineStateDto>('/engine/stop', { method: 'POST' }),
  resumeEngine: () => requestJson<EngineStateDto>('/engine/resume', { method: 'POST' }),

  getReels: (sort?: ReelSort) =>
    requestJson<ReelDto[]>(sort ? `/reels?sort=${encodeURIComponent(sort)}` : '/reels'),
  updateReel: (id: string, tracked: boolean) =>
    requestJson<ReelDto>(`/reels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ tracked }),
    }),

  getRules: () => requestJson<RuleDto[]>('/rules'),
  createRule: (payload: {
    name: string;
    reelId: string | null;
    matchType: MatchType;
    keywords: string[];
    fuzzyLimit: number | null;
    priority: number;
    enabled: boolean;
    variations?: Array<{ text: string; enabled: boolean }>;
  }) =>
    requestJson<RuleMutationDto>('/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateRule: (
    id: number,
    payload: {
      name?: string;
      reelId?: string | null;
      matchType?: MatchType;
      keywords?: string[];
      fuzzyLimit?: number | null;
      priority?: number;
      enabled?: boolean;
    },
  ) =>
    requestJson<RuleMutationDto>(`/rules/${String(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteRule: (id: number) =>
    requestJson<DeleteResultDto>(`/rules/${String(id)}`, { method: 'DELETE' }),

  createVariation: (ruleId: number, payload: { text: string; enabled?: boolean }) =>
    requestJson<VariationMutationDto>(`/rules/${String(ruleId)}/variations`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateVariation: (
    ruleId: number,
    variationId: number,
    payload: { text?: string; enabled?: boolean; position?: number },
  ) =>
    requestJson<VariationMutationDto>(
      `/rules/${String(ruleId)}/variations/${String(variationId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  deleteVariation: (ruleId: number, variationId: number) =>
    requestJson<DeleteResultDto>(
      `/rules/${String(ruleId)}/variations/${String(variationId)}`,
      { method: 'DELETE' },
    ),

  getComments: (params: {
    status?: CommentStatus;
    reelId?: string;
    sort?: CommentSort;
    groupBy?: CommentGroupBy;
    limit?: number;
    offset?: number;
  }) => {
    const search = new URLSearchParams();
    if (params.status) search.set('status', params.status);
    if (params.reelId) search.set('reelId', params.reelId);
    if (params.sort) search.set('sort', params.sort);
    if (params.groupBy) search.set('groupBy', params.groupBy);
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    const qs = search.toString();
    return requestJson<CommentsListDto>(qs.length > 0 ? `/comments?${qs}` : '/comments');
  },
  approveComment: (id: string) =>
    requestJson<unknown>(`/comments/${encodeURIComponent(id)}/approve`, { method: 'POST' }),
  rejectComment: (id: string) =>
    requestJson<unknown>(`/comments/${encodeURIComponent(id)}/reject`, { method: 'POST' }),
  retryComment: (id: string) =>
    requestJson<unknown>(`/comments/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  sendManualReply: (id: string, text: string) =>
    requestJson<ManualReplyResponseDto>(`/comments/${encodeURIComponent(id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  getSettings: () => requestJson<SettingsDto>('/settings'),
  updateSettings: (payload: Partial<SettingsDto>) =>
    requestJson<SettingsDto>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  getCopyFromTestStatus: () => requestJson<CopyFromTestStatusDto>('/settings/copy-from-test'),
  copyFromTest: () => requestJson<CopyFromTestResultDto>('/settings/copy-from-test', { method: 'POST' }),

  getEvents: (params: { level?: EventLevel; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.level) search.set('level', params.level);
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    const qs = search.toString();
    return requestJson<EventDto[]>(qs.length > 0 ? `/events?${qs}` : '/events');
  },

  getAiProviders: () => requestJson<AiProvidersResponseDto>('/ai/providers'),
  updateAiProviders: (providers: Array<{ id: AiProviderId; enabled: boolean; model: string }>) =>
    requestJson<AiProvidersResponseDto>('/ai/providers', {
      method: 'PATCH',
      body: JSON.stringify({ providers }),
    }),
  testAiProvider: (payload: { providerId: AiProviderId; model: string }) =>
    requestJson<AiTestResponseDto>('/ai/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  generateAiReplies: (payload: {
    mode: AiGenerateMode;
    sourceText: string;
    count: number;
    existingTexts: string[];
  }) =>
    requestJson<AiGenerateResponseDto>('/ai/generate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  improveAiReply: (text: string) =>
    requestJson<AiImproveResponseDto>('/ai/improve', {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
};
