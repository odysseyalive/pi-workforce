/** Loaded beside one extension of the user in a Pi of its own (login-extension.ts): write down which
 * logins that extension brings, and end before anything else happens. */
import { writeFileSync } from "node:fs";
import { broughtLogin, isExtensionLogin, LOOK_OUT_ENV } from "./login-extension.ts";

export default function look(pi: any): void {
  const out = process.env[LOOK_OUT_ENV];
  if (!out) return;
  pi.on("session_start", (_event: any, { modelRegistry }: any) => {
    const providers: string[] = modelRegistry.getRegisteredProviderIds?.() ?? [];
    writeFileSync(out, JSON.stringify(Object.fromEntries(providers.filter((provider) => isExtensionLogin(modelRegistry, provider))
      .map((provider) => [provider, broughtLogin(modelRegistry, provider)]))));
    process.exit(0);
  });
}
