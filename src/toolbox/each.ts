import { because, CliError, EXIT, localFsError } from "../errors.js";
import { catchJson, printJson, type Ctx } from "../generate.js";
import { noteFact } from "../telemetry.js";
import { shown } from "./io.js";
import type { Tool, ToolCall } from "./registry.js";

// A one-file tool on many files: the same tool, the same flags, one process.
// A file that fails is reported in its place and the rest still run.

interface Failure {
  file: string;
  error: { message: string; exit_code: number; hint?: string; details?: unknown };
  reason?: string;
}

export async function runEach(ctx: Ctx, tool: Tool, call: ToolCall, files: string[]): Promise<number> {
  const results: Record<string, unknown>[] = [];
  const failures: Failure[] = [];
  let hint: unknown;
  for (const [i, file] of files.entries()) {
    // People get the one "Next:" line, after the last file.
    const one: Ctx = { ...ctx, globals: { ...ctx.globals, quiet: ctx.globals.quiet || (!ctx.jsonOut && i < files.length - 1) } };
    if (!ctx.jsonOut) process.stdout.write(`${i ? "\n" : ""}${shown(file)}\n`);
    try {
      const { printed } = await catchJson(() => tool.run(one, { ...call, args: [file] }));
      const { hint: next, ...result } = (printed[0] ?? {}) as Record<string, unknown>;
      hint ??= next;
      results.push({ file: shown(file), ...result });
    } catch (thrown) {
      const err = localFsError(thrown) ?? thrown;
      // A bug in the CLI, or a disk that will not take the next file either.
      if (!(err instanceof CliError) || err.exitCode === EXIT.ERROR) throw err;
      const failure: Failure = { file: shown(file), error: { message: err.message, exit_code: err.exitCode, hint: err.hint, details: err.details }, reason: err.reason };
      failures.push(failure);
      results.push({ file: failure.file, error: failure.error });
      if (!ctx.jsonOut) process.stderr.write(`Error: ${err.message}\n${err.hint ? `${err.hint}\n` : ""}`);
    }
  }
  // Every file refused in the same words is about the command (a bad flag),
  // not the files: one plain error.
  if (ctx.jsonOut && failures.length > 1 && failures.length === files.length && failures.every(f => f.error.message === failures[0].error.message)) {
    const [{ error, reason }] = failures;
    const err = new CliError(error.message, error.exit_code, error.hint, error.details);
    throw reason ? because(reason, err) : err;
  }
  if (ctx.jsonOut) printJson({ count: files.length, failed: failures.length, results, ...(hint && !ctx.globals.quiet ? { hint } : {}) }, false);
  if (!failures.length) return EXIT.OK;
  if (failures[0].reason) noteFact("error_code", failures[0].reason);
  process.stderr.write(`Error: ${failures.length} of ${files.length} file${files.length === 1 ? "" : "s"} failed: ${failures.slice(0, 5).map(f => f.file).join(", ")}${failures.length > 5 ? ` and ${failures.length - 5} more` : ""}\n`);
  return failures[0].error.exit_code;
}
