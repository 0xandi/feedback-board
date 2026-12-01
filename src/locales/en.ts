import type { FullMessages } from "../messages.js";
import base from "./en-base.js";
import ui from "./en-ui.js";

/** English, complete: the default export of feedback-board/locales/en. */
const en: FullMessages = { ...base, ui };

export default en;
