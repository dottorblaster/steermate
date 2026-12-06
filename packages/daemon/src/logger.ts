import { appendFileSync, statSync, writeFileSync } from "node:fs";

export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface LoggerOptions {
  level?: LogLevel;
  filePath?: string;
  maxFileBytes?: number;
  sink?: (line: string) => void;
  now?: () => Date;
}

export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

export class Logger {
  private readonly level: LogLevel;
  private readonly filePath: string | undefined;
  private readonly maxFileBytes: number;
  private readonly sink: (line: string) => void;
  private readonly now: () => Date;
  private fileBytes = 0;
  private fileErrorReported = false;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? "info";
    this.filePath = options.filePath;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.sink = options.sink ?? ((line) => process.stderr.write(`${line}\n`));
    this.now = options.now ?? (() => new Date());

    if (this.filePath) {
      try {
        this.fileBytes = statSync(this.filePath).size;
      } catch {
        this.fileBytes = 0;
      }
    }
  }

  error(event: string, fields?: LogFields): void {
    this.write("error", event, fields);
  }

  warn(event: string, fields?: LogFields): void {
    this.write("warn", event, fields);
  }

  info(event: string, fields?: LogFields): void {
    this.write("info", event, fields);
  }

  debug(event: string, fields?: LogFields): void {
    this.write("debug", event, fields);
  }

  isEnabled(level: LogLevel): boolean {
    return LEVEL_PRIORITY[level] <= LEVEL_PRIORITY[this.level];
  }

  private write(level: LogLevel, event: string, fields?: LogFields): void {
    if (!this.isEnabled(level)) {
      return;
    }

    const entry = {
      ts: this.now().toISOString(),
      level,
      event,
      ...fields,
    };
    const line = JSON.stringify(entry);

    this.sink(line);
    this.writeFile(line);
  }

  private writeFile(line: string): void {
    if (!this.filePath) {
      return;
    }

    const lineBytes = Buffer.byteLength(line, "utf8") + 1;

    try {
      if (this.fileBytes + lineBytes > this.maxFileBytes) {
        writeFileSync(this.filePath, "", { mode: 0o600 });
        this.fileBytes = 0;
      }

      appendFileSync(this.filePath, `${line}\n`, { mode: 0o600 });
      this.fileBytes += lineBytes;
      this.fileErrorReported = false;
    } catch {
      if (!this.fileErrorReported) {
        this.fileErrorReported = true;
        this.sink(
          JSON.stringify({
            ts: this.now().toISOString(),
            level: "warn",
            event: "logger.file_write_failed",
          }),
        );
      }
    }
  }
}

export function parseLogLevel(value: string | undefined): LogLevel {
  if (value === undefined || value.length === 0) {
    return "info";
  }

  if ((LOG_LEVELS as readonly string[]).includes(value)) {
    return value as LogLevel;
  }

  throw new Error(`Unsupported log level: ${value}`);
}
