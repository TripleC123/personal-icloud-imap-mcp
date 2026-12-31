// What each tool can do, told to the app so it can decide when to ask the user.
// These are hints: the app is free to ignore them.

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

const read: ToolAnnotations = { readOnlyHint: true };
const change: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };
const destructive: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };
/** Destructive, and can reach people outside the account. */
const outbound: ToolAnnotations = { ...destructive, openWorldHint: true };

export const TOOL_HINTS: Record<string, ToolAnnotations> = {
  list_accounts: read,
  list_folders: read,
  list_messages: read,
  get_message: read,
  search_messages: read,
  get_thread: read,
  get_attachment: read,
  check_send_status: read,
  list_calendar_accounts: read,
  list_calendars: read,
  list_events: read,
  get_event: read,
  list_subscribed_calendars: read,
  list_subscribed_events: read,
  find_free_slots: read,

  save_draft: change,
  create_upload_link: change,
  copy_messages: change,
  create_folder: change,
  mark_read: change,
  mark_unread: change,
  flag_messages: change,
  unflag_messages: change,

  send_message: outbound,
  reply_message: outbound,
  forward_message: outbound,
  create_event: outbound,
  update_event: outbound,
  delete_event: outbound,
  move_messages: destructive,
  set_flags: destructive,
  delete_messages: destructive,
  delete_folder: destructive,
  rename_folder: destructive,
};
