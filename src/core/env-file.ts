// @topic source-classification
/**
 * Environment files (`.env`, `.env.*`, `.envrc`, `*.env`) hold secrets, so captures list them and never
 * keep their contents. The templates `.env.example`, `.env.sample` and `.env.template` stay readable. Browser code imports this too.
 */
export const isSecretEnvFile = (file: string): boolean =>
    /(?:^|\/)\.env(?:rc|\.[^/]*)?$|\.env$/i.test(file) && !/\.(?:example|sample|template)$/i.test(file);
