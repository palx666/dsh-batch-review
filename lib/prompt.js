/**
 * The system-prompt section that ships the routing rule with the plugin.
 *
 * The skill covers the same ground for models that load it, but a skill is
 * discovered per session and can be skipped; a prompt section is always present.
 * The text is paid on every request, so it stays compact and only says what
 * changes behaviour, not repeat the tool description. The final paragraph
 * states how a settled receipt's answered_at may be used.
 */

export const PROMPT_SECTION = 'dsh-batch-review:routing';

export const PROMPT_TEXT = [
  'When the user owes a decision — confirm, choose, approve, reject, rate or comment —',
  'give a clickable surface, never prose.',
  'Say in prose what you ask before calling batch_review; a bare panel is a blank turn.',
  'Use batch_review for everything, single items included; ask_user_question only for',
  'plan/host approvals.',
  'An unanswered item is not an approval: follow up, never assume it passed.',
  "A settled review's answered_at is the plugin's host-clock time (ISO 8601 UTC);",
  'use it for the approval-completion time only when the receipt shows every item',
  'approved. A receipt without answered_at carries no recorded settlement time.',
].join(' ');

/**
 * Register the section on the host prompt assembly.
 *
 * @param ctx host context; `systemPrompt` is optional, so a composition without it
 *   still gets the tool and the skill.
 * @returns the disposer that removes the section again, or undefined
 */
export function registerPrompt(ctx) {
  let dispose = null;
  try {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      dispose = promptCtx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: 50,
        text: PROMPT_TEXT,
      });
      return () => {
        try {
          dispose?.();
        } catch {
          /* unloading must not throw */
        }
        dispose = null;
      };
    });
  } catch (error) {
    ctx.logger?.warn?.(`dsh-batch-review: prompt section not registered: ${String(error?.message ?? error)}`);
    return undefined;
  }
  return () => {
    try {
      dispose?.();
    } catch {
      /* unloading must not throw */
    }
    dispose = null;
  };
}
