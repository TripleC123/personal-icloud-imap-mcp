import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  // The quoting thread in lib/quote.ts loads these by name at run time.
  serverExternalPackages: ["imapflow", "nodemailer", "mailparser", "isomorphic-dompurify"],
};

export default config;
