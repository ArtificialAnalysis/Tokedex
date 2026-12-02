/**
 * The name the pinned Copilot (clients/pins.json) gives its shell tool. It is
 * what Copilot advertises to the model, what --available-tools must name for
 * Copilot to keep the tool, and what the replay double retargets a recorded
 * call to. Copilot's permission kind for the same tool is `shell`, which is
 * not a tool name.
 */
const COPILOT_SHELL_TOOL = "bash";

export { COPILOT_SHELL_TOOL };
