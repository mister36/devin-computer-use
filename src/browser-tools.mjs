import { z } from "zod";

import { BrowserError } from "./browser-client.mjs";

const taskId = z.string().uuid()
  .describe("Task id returned by browser_start_task. Only task tabs are reachable; no other tabs or AX fallback exist.");
const tabId = z.number().int().positive()
  .describe("A tab id belonging to the task, from browser_task_status/browser_open_tab.");
const observationId = z.string().uuid()
  .describe("observationId from the most recent browser_state result for this tab.");
const url = z.string().refine((value) => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}, "http(s) URL only; no credentials or other schemes.")
  .describe("http(s) URL only; no credentials or other schemes.");
const coords = {
  x: z.number().describe("Horizontal coordinate in screenshot pixels (as returned by browser_state)."),
  y: z.number().describe("Vertical coordinate in screenshot pixels."),
};
const keyEnum = z.enum([
  "Enter", "Tab", "Escape", "Backspace", "Delete",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space",
]);
const screenshotFields = {
  format: z.enum(["png", "jpeg"]).optional()
    .describe('Screenshot image format (default "png"). Use "jpeg" for faster, smaller 900p screenshots.'),
  quality: z.number().int().min(1).max(100).optional()
    .describe('JPEG quality 1–100 (default 80 when format is "jpeg"; ignored for png).'),
  maxEdge: z.number().int().min(320).max(1280).optional()
    .describe('Maximum screenshot edge in pixels (default 900 for "jpeg", 1280 for "png").'),
};
const jitterFields = {
  minDelayMs: z.number().int().min(0).max(5_000).optional()
    .describe("Minimum human-like jitter delay in ms between steps (default 80)."),
  maxDelayMs: z.number().int().min(0).max(5_000).optional()
    .describe("Maximum human-like jitter delay in ms between steps (default 220). Set both to 0 to disable."),
};
const extractFields = {
  scrolls: z.number().int().min(0).max(20).optional()
    .describe("How many screens to scroll down while collecting items (default 0: only what is loaded now)."),
  maxItems: z.number().int().min(1).max(200).optional().describe("Stop after this many items (default 60)."),
  maxTextLength: z.number().int().min(40).max(2000).optional()
    .describe("Characters of text kept per item (default 400)."),
};
const batchAction = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("click"),
    ...coords,
  }),
  z.object({
    type: z.literal("type_text"),
    text: z.string().max(20_000).describe("Text to insert into the focused element."),
  }),
  z.object({
    type: z.literal("press_key"),
    key: keyEnum,
  }),
  z.object({
    type: z.literal("scroll"),
    ...coords,
    deltaX: z.number().describe("Horizontal scroll delta in CSS pixels."),
    deltaY: z.number().describe("Vertical scroll delta in CSS pixels; positive scrolls down."),
  }),
  z.object({
    type: z.literal("wait"),
    ms: z.number().int().min(0).max(5_000).describe("Explicit pause in milliseconds (max 5000)."),
  }),
]);
const formField = z.object({
  selector: z.string().trim().min(1).optional().describe("CSS selector for the input, textarea, or select."),
  name: z.string().trim().min(1).optional().describe("Exact HTML name attribute."),
  label: z.string().trim().min(1).optional().describe("Case-insensitive label, aria-label, or placeholder text."),
  value: z.union([z.string().max(20_000), z.boolean()]).describe("Value to set (boolean for checkbox/radio)."),
  clear: z.boolean().optional().describe("Replace existing value instead of appending (default true)."),
}).refine((field) => Boolean(field.selector || field.name || field.label), {
  message: "Each field must specify at least one of selector, name, or label.",
});

const APPROVAL_NOTE = "The task runs inside the Devin Browser Tasks Chrome extension, where "
  + "the user approves each task unless they enabled the extension's auto-approve setting; "
  + "these tools never fall back to the desktop AX helper.";

function textResult(text, extra = {}) {
  return { content: [{ type: "text", text }], ...extra };
}

function errorResult(error) {
  const code = error instanceof BrowserError || error?.code ? error.code : "error";
  return textResult(`${code}: ${error.message}`, { isError: true });
}

function stateResult(state) {
  const { screenshot, ...rest } = state || {};
  const { png, data, ...meta } = screenshot || {};
  const imageData = data || png;
  const mimeType = meta.mimeType || (meta.format === "jpeg" ? "image/jpeg" : "image/png");
  const content = [{
    type: "text",
    text: JSON.stringify(screenshot ? { ...rest, screenshot: meta } : rest, null, 2),
  }];
  if (imageData) {
    content.push({ type: "image", data: imageData, mimeType });
  }
  return { content };
}

export function createBrowserTools(client) {
  const call = async (method, params, { state = false, compact = false } = {}) => {
    let result;
    try {
      result = await client.request(method, params);
    } catch (error) {
      return errorResult(error);
    }
    if (state) {
      return stateResult(result);
    }
    return textResult(compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  };

  return [
    {
      name: "browser_start_task",
      description: `Start a Chrome browser task. If it returns status "active" with tabs, proceed directly; if it returns "pending", ask the user to approve it in the Devin Browser Tasks extension. ${APPROVAL_NOTE}`,
      inputSchema: {
        title: z.string().trim().min(1).max(80).describe("Short task title shown in the extension approval popup."),
        url,
      },
      handler: (params) => call("browser_start_task", params),
    },
    {
      name: "browser_task_status",
      description: `Check whether the user approved a browser task and list its owned tabs. ${APPROVAL_NOTE}`,
      inputSchema: { taskId },
      handler: (params) => call("browser_task_status", params),
    },
    {
      name: "browser_open_tab",
      description: `Open a new background tab inside an approved browser task's tab group. ${APPROVAL_NOTE}`,
      inputSchema: { taskId, url },
      handler: (params) => call("browser_open_tab", params),
    },
    {
      name: "browser_close_tab",
      description: `Close a single tab belonging to an active browser task headlessly via Chrome's tabs API (works even when the screen is locked). ${APPROVAL_NOTE}`,
      inputSchema: { taskId, tabId },
      handler: (params) => call("browser_close_tab", params),
    },
    {
      name: "browser_state",
      description: `Observe a task tab: viewport screenshot plus a bounded accessibility tree and an observationId required by input tools. ${APPROVAL_NOTE}`,
      inputSchema: { taskId, tabId, ...screenshotFields },
      handler: (params) => call("browser_state", params, { state: true }),
    },
    {
      name: "browser_click",
      description: `Left-click a point in a task tab using screenshot pixel coordinates. Ask the user before actions that send, post, purchase or delete. ${APPROVAL_NOTE}`,
      inputSchema: { taskId, tabId, observationId, ...coords, ...screenshotFields },
      handler: (params) => call("browser_click", params, { state: true }),
    },
    {
      name: "browser_type_text",
      description: `Insert text into the focused field of a task tab (focus it with browser_click first). Ask the user before sending messages. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        observationId,
        text: z.string().max(20_000).describe("Text to insert; it does not select-all or submit."),
        ...screenshotFields,
      },
      handler: (params) => call("browser_type_text", params, { state: true }),
    },
    {
      name: "browser_press_key",
      description: `Press one key (Enter, Tab, Escape, Backspace, Delete, arrows, Space) in a task tab. No browser shortcuts or modifiers. Enter can submit forms — ask the user before sending or posting. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        observationId,
        key: keyEnum,
        ...screenshotFields,
      },
      handler: (params) => call("browser_press_key", params, { state: true }),
    },
    {
      name: "browser_scroll",
      description: `Scroll a task tab at a point (screenshot pixels) by CSS-pixel deltas; positive deltaY scrolls down. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        observationId,
        ...coords,
        deltaX: z.number().describe("Horizontal scroll delta in CSS pixels."),
        deltaY: z.number().describe("Vertical scroll delta in CSS pixels; positive scrolls down."),
        ...screenshotFields,
      },
      handler: (params) => call("browser_scroll", params, { state: true }),
    },
    {
      name: "browser_batch",
      description: "Run an ordered sequence of 1–25 input actions (click, type_text, press_key, scroll, wait) on a task tab "
        + "in one round trip, with configurable human-like jitter between steps and a single observation at the end. "
        + `Ask the user before actions that send, post, purchase or delete. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        observationId,
        actions: z.array(batchAction).min(1).max(25).describe("Ordered list of actions to run on the tab."),
        ...jitterFields,
        observe: z.boolean().optional().describe("Return a fresh post-batch observation (default true)."),
        ...screenshotFields,
      },
      handler: (params) => call("browser_batch", params, { state: true }),
    },
    {
      name: "browser_form_fill",
      description: "Fill one or more form fields (inputs, file inputs via absolute local path, textareas, selects, checkboxes, contenteditable) by CSS selector, "
        + "name, or label in one call with human-like jitter between fields, optionally submitting. "
        + `Ask the user before submitting forms that send, post, purchase or delete. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        fields: z.array(formField).min(1).max(25).describe("Ordered list of form fields to fill."),
        submit: z.boolean().optional().describe("Press Enter after filling all fields (default false)."),
        submitSelector: z.string().trim().min(1).optional()
          .describe("CSS selector of a submit button to click after filling all fields."),
        ...jitterFields,
        observe: z.boolean().optional().describe("Return a fresh post-fill observation (default true)."),
        ...screenshotFields,
      },
      handler: (params) => call("browser_form_fill", params, { state: true }),
    },
    {
      name: "browser_navigate",
      description: `Navigate a task tab to a new http(s) URL, then return a fresh observation. ${APPROVAL_NOTE}`,
      inputSchema: { taskId, tabId, url, ...screenshotFields },
      handler: (params) => call("browser_navigate", params, { state: true }),
    },
    {
      name: "browser_extract",
      description: "Read a task tab as structured data in one call: the page's repeated items (feed posts, search results, "
        + "list rows) with text, links, image and time, optionally scrolling to load more. Much faster and smaller than "
        + "looping browser_state + browser_scroll; use it to read feeds, timelines, inboxes and result lists, and "
        + `browser_state only when you need to click or type. Read-only apart from scrolling. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        ...extractFields,
      },
      handler: (params) => call("browser_extract", params, { compact: true }),
    },
    {
      name: "browser_navigate_and_extract",
      description: "Navigate a task tab to a new http(s) URL and extract structured page items in a single call, "
        + `skipping the screenshot and accessibility tree. ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        tabId,
        url,
        ...extractFields,
        settleMs: z.number().int().min(0).max(5_000).optional()
          .describe("Milliseconds to wait after navigation commits before extracting (default 400)."),
      },
      handler: (params) => call("browser_navigate_and_extract", params, { compact: true }),
    },
    {
      name: "browser_end_task",
      description: "Release control of a browser task. By default its tabs and named tab group stay open; pass "
        + `closeTabs: true to close all task tabs headlessly (works even when the screen is locked). ${APPROVAL_NOTE}`,
      inputSchema: {
        taskId,
        closeTabs: z.boolean().optional()
          .describe("Close all tabs still in the task's tab group (default false)."),
      },
      handler: (params) => call("browser_end_task", params),
    },
  ];
}
