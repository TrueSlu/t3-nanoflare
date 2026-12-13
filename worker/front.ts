import { createSplitApp } from "./app";

const { handler, nanocode } = createSplitApp();
export const { SessionRunner } = nanocode;

export default handler;
