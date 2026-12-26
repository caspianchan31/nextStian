/**
 * The API key used by the playground, held in this tab's memory only. It is gone
 * on reload and never written to storage.
 */
let playgroundKey = '';

export const getPlaygroundKey = () => playgroundKey;
export const setPlaygroundKey = (value: string) => {
  playgroundKey = value;
};
