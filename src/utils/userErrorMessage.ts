export const QUOTA_EXHAUSTED_USER_MESSAGE =
  'Database daily quota is currently full. Your data was not saved. Please try again later.';

export const PERMISSION_DENIED_USER_MESSAGE =
  'You do not have permission to perform this action.';

export const NETWORK_ERROR_USER_MESSAGE =
  'Connection issue while saving. Please verify before retrying.';

interface ParsedErrorDetails {
  code: string;
  status: number | null;
  rawMessage: string;
  unwrappedMessage: string;
  hadStructuredJson: boolean;
}

function tryParseFirestoreJson(raw: string): {
  error?: string;
  operationType?: string;
  path?: string | null;
  authInfo?: unknown;
} | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      ('error' in parsed || 'authInfo' in parsed || 'operationType' in parsed || 'path' in parsed)
    ) {
      return {
        error: typeof parsed.error === 'string' ? parsed.error : undefined,
        operationType: typeof parsed.operationType === 'string' ? parsed.operationType : undefined,
        path: typeof parsed.path === 'string' || parsed.path === null ? parsed.path : undefined,
        authInfo: parsed.authInfo,
      };
    }
  } catch {
    // Not valid JSON
  }
  return null;
}

export function extractErrorDetailsForUi(err: unknown): ParsedErrorDetails {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '').trim().toLowerCase()
      : '';
  const status =
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : null;

  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message || '')
          : '';

  const parsedJson = tryParseFirestoreJson(rawMessage);
  const unwrappedMessage = (parsedJson?.error || rawMessage || '').trim();

  return {
    code,
    status,
    rawMessage: rawMessage.trim(),
    unwrappedMessage,
    hadStructuredJson: Boolean(parsedJson),
  };
}

export function isQuotaExhaustedError(err: unknown): boolean {
  const { code, status, rawMessage, unwrappedMessage } = extractErrorDetailsForUi(err);
  if (code === 'google_rate_limit' || code === 'auth/too-many-requests') {
    return false;
  }
  if (status === 429) return true;
  if (
    code === 'resource-exhausted' ||
    code === 'resource_exhausted' ||
    code === 'firestore/resource-exhausted' ||
    code === '429'
  ) {
    return true;
  }

  const combined = `${rawMessage} ${unwrappedMessage}`.toLowerCase();
  return (
    combined.includes('resource-exhausted') ||
    combined.includes('resource_exhausted') ||
    combined.includes('quota exceeded') ||
    combined.includes('quota metric') ||
    combined.includes('free daily') ||
    combined.includes('daily quota') ||
    combined.includes('database daily quota') ||
    combined.includes('firestore read failed (429)') ||
    combined.includes('firestore batch read failed (429)') ||
    combined.includes('firestore list failed (429)') ||
    /\b(?:http|status)\s*429\b/i.test(combined)
  );
}

export function isPermissionDeniedError(err: unknown): boolean {
  if (isQuotaExhaustedError(err)) return false;
  const { code, status, rawMessage, unwrappedMessage } = extractErrorDetailsForUi(err);
  if (status === 403) return true;
  if (
    code === 'permission-denied' ||
    code === 'permission_denied' ||
    code === 'firestore/permission-denied'
  ) {
    return true;
  }

  const combined = `${rawMessage} ${unwrappedMessage}`.toLowerCase();
  return (
    combined.includes('permission-denied') ||
    combined.includes('permission_denied') ||
    combined.includes('missing or insufficient permissions') ||
    /\b7\s+permission[-_ ]denied\b/i.test(combined)
  );
}

export function isNetworkConnectionError(err: unknown): boolean {
  if (isQuotaExhaustedError(err) || isPermissionDeniedError(err)) return false;
  const { code, rawMessage, unwrappedMessage } = extractErrorDetailsForUi(err);
  if (
    code === 'unavailable' ||
    code === 'aborted' ||
    code === 'deadline-exceeded' ||
    code === 'failed-precondition' ||
    code === 'firestore/unavailable' ||
    code === 'firestore/aborted' ||
    code === 'firestore/deadline-exceeded' ||
    code === 'auth/network-request-failed'
  ) {
    return true;
  }

  const combined = `${rawMessage} ${unwrappedMessage}`.toLowerCase();
  return (
    combined.includes('code=unavailable') ||
    combined.includes('code=aborted') ||
    combined.includes('code=deadline-exceeded') ||
    combined.includes('14 unavailable') ||
    combined.includes('10 aborted') ||
    combined.includes('4 deadline_exceeded') ||
    combined.includes('network-request-failed') ||
    combined.includes('network request failed') ||
    combined.includes('failed to fetch') ||
    combined.includes('networkerror') ||
    combined.includes('client is offline') ||
    combined.includes('could not reach cloud firestore backend') ||
    combined.includes('failed to get document from server') ||
    combined.includes('failed to get documents from server') ||
    combined.includes('connection failed') ||
    combined.includes('connection reset') ||
    combined.includes('network connection was lost') ||
    combined.includes('err_internet_disconnected') ||
    combined.includes('request time out') ||
    /\b(?:unavailable|aborted|deadline-exceeded|the operation was aborted)\b/i.test(combined)
  );
}

export function containsSensitiveInternalMetadata(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return true;

  const lower = trimmed.toLowerCase();
  if (
    lower.includes('authinfo') ||
    lower.includes('"userid"') ||
    lower.includes('userid:') ||
    lower.includes('emailverified') ||
    lower.includes('providerinfo') ||
    lower.includes('tenantid') ||
    lower.includes('operationtype') ||
    lower.includes('project_number') ||
    lower.includes('googleapis.com') ||
    lower.includes('firebaseerror') ||
    lower.includes('firebase: error') ||
    lower.includes('(firestore/') ||
    lower.includes('(auth/') ||
    lower.includes('[code=')
  ) {
    return true;
  }

  if (
    /(?:^|[\s("'])(?:projects|databases|documents|shops|adminAuthMap|staffAuthMap|staffLookup|adminLookup)\/[^\s"')]+/i.test(
      trimmed
    )
  ) {
    return true;
  }

  if (/"email"\s*:/.test(lower)) {
    return true;
  }

  return false;
}

export function getSafeUserErrorMessage(err: unknown, fallback: string): string {
  if (isQuotaExhaustedError(err)) {
    return QUOTA_EXHAUSTED_USER_MESSAGE;
  }
  if (isPermissionDeniedError(err)) {
    return PERMISSION_DENIED_USER_MESSAGE;
  }
  if (isNetworkConnectionError(err)) {
    return NETWORK_ERROR_USER_MESSAGE;
  }

  const { unwrappedMessage, hadStructuredJson } = extractErrorDetailsForUi(err);
  if (!unwrappedMessage) {
    return fallback;
  }
  if (containsSensitiveInternalMetadata(unwrappedMessage)) {
    return fallback;
  }
  // If the original error was raw FirestoreErrorInfo JSON and didn't map cleanly to a safe user message,
  // still refuse to leak raw Firestore driver text if it looks internal.
  if (hadStructuredJson && /\b(?:rpc|grpc|firestore|status\s*code)\b/i.test(unwrappedMessage)) {
    return fallback;
  }
  return unwrappedMessage;
}

export function sanitizeUiAlertText(message: string, fallback = 'An error occurred. Please try again.'): string {
  if (
    isQuotaExhaustedError(message) ||
    isPermissionDeniedError(message) ||
    isNetworkConnectionError(message) ||
    containsSensitiveInternalMetadata(message)
  ) {
    return getSafeUserErrorMessage(message, fallback);
  }
  return message;
}
