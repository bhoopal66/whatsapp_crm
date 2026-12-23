-- 475: what a customer wrote to another number of ours was not missed.
--
-- Two numbers that WhatsApp had blocked were linked again on 2026-12-22, and
-- each one's gateway then listed the chats the other had had until the block.
-- Most likely they were set up on each other's phone: a phone keeps its chats
-- when another number is set up on it. The reading of missed messages (471)
-- asks whatsapp_outage_known what is here already, and that looked under the
-- number itself only, so 190 messages that had come in on the other number went
-- through the queue once more. Each was found in its chat and dropped, because
-- company numbers share one chat per customer. A personal number (190) has
-- chats of its own: what customers wrote there would have been filed a second
-- time, in a chat the whole team can read.
--
-- For a company number the list now also holds what customers wrote on every
-- other number, or on one deleted since. Only what customers wrote: a message
-- between two of our own numbers belongs in the chats of both, and stands under
-- the other one as ours. A personal number's list stays as it was, because its
-- reading files what the phone sent too, and the ids do not say which is which.
--
-- Nothing else changes in the body, which is 471's: run this file again after
-- it. Apply after 474. Safe to run twice.
-- supabase/ci/verify-missed-messages.sql asserts it.

CREATE OR REPLACE FUNCTION public.whatsapp_outage_known(p_outage uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    -- created_at is the time WhatsApp gave the message. For a company number
    -- also what customers wrote on every other number (475).
    'messages', coalesce((
      SELECT jsonb_agg(m.message_id)
        FROM public.messages m
        JOIN public.conversations c ON c.id = m.conversation_id
       WHERE c.account_id = o.account_id
         AND m.created_at >= o.read_from - interval '1 hour'
         AND m.message_id IS NOT NULL
         AND (m.channel_id = o.config_id
              OR (m.sender_type = 'customer' AND NOT w.is_personal))), '[]'::jsonb),
    'group_messages', coalesce((
      SELECT jsonb_agg(x.id) FROM (
        SELECT m.wa_message_id AS id
          FROM public.whatsapp_groups g
          JOIN public.whatsapp_group_messages m ON m.group_id = g.id
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND m.created_at >= o.read_from - interval '1 hour'
        UNION
        SELECT m.wa_message_id
          FROM public.submission_groups g
          JOIN public.submission_group_messages m ON m.group_id = g.id
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND m.wa_message_id IS NOT NULL
           AND coalesce(m.wa_timestamp, m.created_at) >= o.read_from - interval '1 hour') x), '[]'::jsonb),
    -- The groups of this number the CRM keeps; the rest are nobody's here.
    'groups', coalesce((
      SELECT jsonb_agg(x.id) FROM (
        SELECT g.wa_group_id AS id FROM public.whatsapp_groups g
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
        UNION
        SELECT g.wa_group_id FROM public.submission_groups g
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND g.wa_group_id IS NOT NULL) x), '[]'::jsonb),
    -- Somebody was erased (222) since: what a number without a customer
    -- wrote before that may be theirs, and stays out.
    'erased_at', (SELECT max(r.at) FROM public.privacy_requests r
                   WHERE r.account_id = o.account_id AND r.kind = 'erase' AND r.at >= o.read_from),
    -- Whose phone was it? The last messages of five chats before it went down
    -- (or came back, for 5.; the check may see that a few minutes late).
    'before', CASE WHEN o.phone IS NULL THEN coalesce((
      SELECT jsonb_agg(x.message_id ORDER BY x.created_at DESC) FROM (
        SELECT l.message_id, l.created_at FROM (
          SELECT DISTINCT ON (m.conversation_id) m.message_id, m.created_at
            FROM public.messages m
           WHERE m.channel_id = o.config_id AND m.message_id IS NOT NULL
             AND m.created_at < o.down_at - interval '1 hour'
             AND m.created_at >= o.down_at - interval '30 days'
           ORDER BY m.conversation_id, m.created_at DESC) l
         ORDER BY l.created_at DESC LIMIT 5) x), '[]'::jsonb) END)
    FROM public.whatsapp_outages o
    JOIN public.whatsapp_config w ON w.id = o.config_id
   WHERE o.id = p_outage
$function$;
REVOKE ALL ON FUNCTION public.whatsapp_outage_known(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_outage_known(uuid) TO service_role;
