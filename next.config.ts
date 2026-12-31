import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  // The quoting thread in lib/quote.ts loads these by name at run time.
  serverExternalPackages: ["imapflow", "nodemailer", "mailparser", "isomorphic-dompurify"],
  // Nobody may put these pages inside their own. Set everywhere, because Next
  // also serves a page at other addresses (authorize.rsc). No form-action
  // here: Chrome would then block the redirect back to the app.
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      ],
    },
  ],
};

export default config;
