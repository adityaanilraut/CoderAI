export interface BundledAssets {
  worker(): Promise<string>;
  clipboard?: () => Promise<string>;
}

declare global {
  // Set by the standalone launcher before importing the CLI.
  var __coderaiBundledAssets: BundledAssets | undefined;
}
