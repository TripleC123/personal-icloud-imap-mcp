// What every tool shares: its hints, how its errors are reported and, for the
// tools that start with one, the check that the account is the user's own.

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { CalendarAccount, MailAccount } from "@/lib/db/schema";
import { TOOL_HINTS } from "./annotations";
import { requireAccount, requireCalendarAccount } from "./context";

type Args<S extends z.ZodRawShape> = z.output<z.ZodObject<S>>;
type AccountShape = z.ZodRawShape & { account_id: z.ZodString };
/** TypeScript cannot read one field of a generic shape; AccountShape makes sure it is a string. */
const accountId = (args: object) => (args as { account_id: string }).account_id;
interface Config<S extends z.ZodRawShape> {
  title: string;
  description: string;
  inputSchema: S;
}

function errorResult(err: unknown): CallToolResult {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: msg }] };
}

export function toolRegistrar(server: McpServer, userId: string) {
  /** A tool. Whatever `run` throws becomes the error the client sees. */
  function tool<S extends z.ZodRawShape>(
    name: string,
    config: Config<S>,
    run: (args: Args<S>) => Promise<CallToolResult>,
  ) {
    const annotations = TOOL_HINTS[name];
    if (!annotations) throw new Error(`no hints for tool ${name}`);
    const handler = async (args: Args<S>) => {
      try {
        return await run(args);
      } catch (e) {
        return errorResult(e);
      }
    };
    server.registerTool(name, { ...config, annotations }, handler as unknown as ToolCallback<S>);
  }

  /**
   * A tool whose first step is loading the user's own mail account. One that
   * refuses some calls before that uses `tool` and calls requireAccount itself.
   */
  function mailTool<S extends AccountShape>(
    name: string,
    config: Config<S>,
    run: (acc: MailAccount, args: Args<S>) => Promise<CallToolResult>,
  ) {
    tool(name, config, async (args) => run(await requireAccount(userId, accountId(args)), args));
  }

  /** The same for a calendar account. These are separate from mail accounts. */
  function calendarTool<S extends AccountShape>(
    name: string,
    config: Config<S>,
    run: (acc: CalendarAccount, args: Args<S>) => Promise<CallToolResult>,
  ) {
    tool(name, config, async (args) => run(await requireCalendarAccount(userId, accountId(args)), args));
  }

  return { tool, mailTool, calendarTool };
}
