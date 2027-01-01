/** True for Markdown that is a video block rather than an inline image. Has no imports, for light client bundles. */
export const isVideoMarkup = (markdown: string): boolean => /^\s*<Video[\s/>]/.test(markdown);
