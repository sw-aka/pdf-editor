/**
 * Type shim for mammoth's pre-bundled browser entry (`mammoth.browser.js`).
 *
 * The mammoth package only ships types for its Node entry point; the
 * browser bundle is a UMD file with no `.d.ts`. We only use
 * `convertToHtml`, so declaring the minimum surface area keeps the
 * typescript build honest without pulling in the Node-only types.
 */
declare module "mammoth/mammoth.browser" {
  export interface ConvertToHtmlOptions {
    arrayBuffer: ArrayBuffer;
  }
  export interface ConvertResult {
    value: string;
    messages: Array<{ type: string; message: string }>;
  }
  export function convertToHtml(
    input: ConvertToHtmlOptions
  ): Promise<ConvertResult>;
}
