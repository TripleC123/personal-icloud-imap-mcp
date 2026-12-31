"use client";

import { CopyBlock } from "./CopyButton";

export function ConnectGuide({ mcpUrl }: { mcpUrl: string }) {
  return (
    <div>
      <ol className="step-list">
        <li>
          <div className="step-body">
            <p>
              In Claude, open{" "}
              <a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">
                <strong>Customize → Connectors</strong>
              </a>
              .
            </p>
          </div>
        </li>
        <li>
          <div className="step-body">
            <p>
              Choose <strong>Add</strong>, then <strong>Add custom connector</strong>.
            </p>
          </div>
        </li>
        <li>
          <div className="step-body">
            <p>Paste the MCP server URL:</p>
            <CopyBlock value={mcpUrl} />
          </div>
        </li>
        <li>
          <div className="step-body">
            <p>
              Sign in here when asked. Check the app name and where it sends you back, then
              press <strong>Allow</strong>.
            </p>
          </div>
        </li>
        <li>
          <div className="step-body">
            <p>
              In a chat, turn the connector on and ask: &ldquo;List my 10 most recent emails.&rdquo;
            </p>
          </div>
        </li>
      </ol>
      <p className="muted" style={{ fontSize: 13 }}>
        This also covers the Claude desktop and phone apps, and Claude Code when it is signed in
        to the same Claude account. Connecting Claude Code directly to this server isn&apos;t
        supported.
      </p>
    </div>
  );
}
