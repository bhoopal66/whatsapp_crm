/**
 * A WhatsApp chat as text for the analysis (agent reviews, migration
 * 403). Pure. Each line names its side: the customer, the new agent
 * under review, a colleague, or the bot. Media and empty rows are left
 * out; a message of ours that failed to send is left out too (the
 * customer never saw it). The prompt masks and caps the result.
 */

export interface ChatRow {
  sender_type: 'customer' | 'agent' | 'bot' | string;
  sender_id: string | null;
  content_text: string | null;
  status?: string | null;
}

export const CHAT_TRANSCRIPT_MAX_MESSAGES = 120;

export function chatTranscript(
  rows: readonly ChatRow[],
  agentId: string
): { text: string; agentMessages: number; messages: number } {
  const lines: string[] = [];
  let agentMessages = 0;
  for (const r of rows) {
    const body = (r.content_text ?? '').replace(/\s+/g, ' ').trim();
    if (!body) continue;
    if (r.sender_type !== 'customer' && r.status === 'failed') continue;
    let who: string;
    if (r.sender_type === 'customer') who = 'Customer';
    else if (r.sender_type === 'bot') who = 'Bot';
    else if (r.sender_id === agentId) {
      who = 'Agent';
      agentMessages += 1;
    } else who = 'Colleague';
    lines.push(`${who}: ${body}`);
  }
  return { text: lines.join('\n'), agentMessages, messages: lines.length };
}
