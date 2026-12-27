// What the server logs. In production each line is one JSON object, elsewhere it
// is text. Secrets and email addresses are taken out here, so an error can be
// logged as it is. Imports nothing, so that every other file can import it.

type Fields = Record<string, unknown>;

const NAMES =
  "access_?token|refresh_?token|id_?token|client_?secret|appsecret_proof|token|signature|hub\\.verify_token|X-Amz-(?:Signature|Credential|Security-Token)";

/** What a secret looks like, and what is left of it. Each reads a text once from start to end, however long it is. */
const SECRETS: [RegExp, string][] = [
  // In an address or a form, and in JSON. A code or a state is only secret in an address: in JSON it says what went wrong.
  [new RegExp(`\\b(${NAMES}|code|state)=[^&\\s"'<>]+`, "gi"), "$1=[redacted]"],
  [new RegExp(`"(${NAMES})"\\s*:\\s*"[^"]*"`, "gi"), '"$1":"[redacted]"'],
  [/\b(Bearer|Basic) +[\w.~+/=-]{8,}/gi, "$1 [redacted]"],
  [/:\/\/[^\s/:@]+:[^\s/@]+@/g, "://[redacted]@"],
  // Links that let people in without signing in.
  [/\/(approve\/e|approve|invite|unsubscribe)\/[^\s/?#"']+/g, "/$1/[redacted]"],
  // Cue's own keys, then those of Meta, Google, Resend and Anthropic.
  [/(?<![\w-])(?:cue_|cuo_(?:at|rt|c)_)[\w-]{20,}/g, "[redacted]"],
  [/(?<![\w-])(?:(?:IG|EAA)[A-Za-z0-9]{30,}|ya29\.[\w-]+|1\/\/[\w-]{20,}|re_\w{16,}|sk-ant-[\w-]+)/g, "[redacted]"],
  // Signed tokens (JWT), and any other word this long, such as a LinkedIn token.
  [/(?<![\w-])(?:eyJ[\w-]+\.[\w-]+\.[\w-]*|[\w-]{100,})/g, "[redacted]"],
  // Of an email address, the first letter and the domain stay.
  [/(?<![\w.%+-])([\w.%+-])[\w.%+-]*@((?:[\w-]+\.)+[A-Za-z]{2,})/g, "$1***@$2"],
];

/** Takes secrets and email addresses out of a text. */
export function redact(text: string): string {
  return SECRETS.reduce((left, [secret, rest]) => left.replace(secret, rest), text);
}

type KnownError = Error & { [field in "code" | "status" | "subcode" | "retryable" | "digest"]?: unknown } & {
  $metadata?: { httpStatusCode?: number; requestId?: string };
};

/** What is logged of an error. Nothing else, because an error can also carry the request it is about, keys included. */
export function serializeError(err: unknown, causes = 3): Fields {
  if (!(err instanceof Error)) return { message: String(err) };
  const { name, message, code, status, subcode, retryable, digest, $metadata, stack, cause } = err as KnownError;
  return {
    name,
    message,
    code,
    status,
    subcode,
    retryable,
    digest,
    httpStatusCode: $metadata?.httpStatusCode,
    requestId: $metadata?.requestId,
    stack,
    // Node's error when a host has several addresses and none answers says nothing itself, only these do.
    errors: err instanceof AggregateError ? err.errors.slice(0, 5).map((e) => (e instanceof Error ? e.message : typeof e)) : undefined,
    cause: cause && causes ? serializeError(cause, causes - 1) : undefined,
  };
}

const SECRET_FIELD = /token|secret|password|authorization|cookie|api_?key/i;
/** In characters. Other texts: 1,000. */
const LONGEST: Record<string, number> = { message: 2_000, stack: 8_000 };

/** What is written for one value of a line. JSON.stringify calls it for each. */
function clean(this: Fields, key: string, value: unknown): unknown {
  const given = this[key];
  if (given instanceof Error || (key === "err" && given !== undefined)) return serializeError(given);
  if (typeof value === "bigint") return String(value);
  if (SECRET_FIELD.test(key) && value && ["string", "object"].includes(typeof value)) return "[redacted]";
  if (typeof value !== "string") return value;
  const text = redact(value);
  const longest = LONGEST[key] ?? 1_000;
  return text.length > longest ? `${text.slice(0, longest)}... (${text.length} characters)` : text;
}

/** A line as text: "[publish] target failed targetId=x", and the stacks below it. */
function asText(line: string): string {
  const { scope, message, ...fields } = JSON.parse(line) as Fields;
  delete fields.time;
  delete fields.level;
  const stacks: unknown[] = [];
  const withoutStacks = (key: string, value: unknown) => {
    if (key !== "stack") return value;
    stacks.push(value);
  };
  const pairs = Object.entries(fields).map(([key, value]) => ` ${key}=${typeof value === "string" ? value : JSON.stringify(value, withoutStacks)}`);
  return [`[${scope}] ${message}${pairs.join("")}`, ...stacks].join("\n");
}

function write(level: "info" | "warn" | "error", scope: string, message: string, fields?: Fields) {
  const head = { time: new Date().toISOString(), level, scope, message };
  let line: string;
  try {
    // The head once more at the end, so that no field takes its place.
    line = JSON.stringify({ ...head, ...fields, ...head }, clean);
  } catch {
    line = JSON.stringify({ ...head, problem: "the other fields can't be written" }, clean);
  }
  console[level](process.env.NODE_ENV === "production" ? line : asText(line));
}

export const log = {
  info: (scope: string, message: string, fields?: Fields) => write("info", scope, message, fields),
  warn: (scope: string, message: string, fields?: Fields) => write("warn", scope, message, fields),
  error: (scope: string, message: string, fields?: Fields) => write("error", scope, message, fields),
};
