'use client';

import { useState, useCallback, useEffect } from 'react';
import { useStageLabel } from '@/hooks/use-stage-label';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import type { ContactNote } from '@/types';
import { CONTACT_NOTE_ADDED_EVENT } from '@/lib/contacts/note-events';
import { sessionCache } from '@/lib/session-cache';
import { useSessionQuery } from '@/hooks/use-session-query';
import {
  panelPartKey,
  prependNote,
  type PanelContact,
} from '@/lib/inbox/contact-panel';
import {
  fetchPanelDeals,
  fetchPanelNotes,
} from '@/lib/inbox/contact-panel-fetch';
import {
  Phone,
  Mail,
  Copy,
  Check,
  DollarSign,
  StickyNote,
  Plus,
  Handshake,
  Sparkles,
  Gauge,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { format } from 'date-fns';
import { useTranslations } from 'next-intl';
import { ContactAvatar } from './contact-avatar';
import { ContactDocumentsRow } from './contact-documents-row';
import { ContactJourneySections } from '@/components/journeys/contact-journey';
import { DealRoomLinks } from '@/components/deal-rooms/room-links';
import { CustomerInsightsCard } from '@/components/insights/customer-insights-card';
import { ConversionChanceCard } from '@/components/insights/conversion-chance-card';
import { showsSalesInsights } from '@/lib/hr/sales-only';
import type { CustomerInsightFigures } from '@/lib/insights/customer-view';
import { HrPanel } from '@/components/hr/hr-panel';
import { formatCurrency } from '@/lib/currency';
import { cn } from '@/lib/utils';

interface ContactSidebarProps {
  /**
   * The contact as far as it is known: the list row's columns at first,
   * the whole contact once the full row (or its cached copy) is there.
   */
  contact: PanelContact | null;
  /** The open chat's id: names the cached deals and notes. */
  conversationId?: string | null;
  /** The open chat's full row: its Smart insights figures, kept live. */
  conversation?: CustomerInsightFigures | null;
  /** The open chat's `inbox_department` (192): an HR chat shows the HR panel. */
  inboxDepartment?: string | null;
  /** Shown at the top (the full row's Retry once every read missed). */
  notice?: React.ReactNode;
  /** The open chat's `assigned_agent_id`: the HR pane's Owner. */
  assignedAgentId?: string | null;
  /** The inbox page's assign callback, so an HR Owner change updates the list. */
  onAssignChange?: (conversationId: string, userId: string | null) => void;
  /** Width class; the HR screens pass a wider one. */
  widthClass?: string;
}

export function ContactSidebar({
  contact,
  conversationId = null,
  conversation = null,
  inboxDepartment = null,
  notice = null,
  assignedAgentId = null,
  onAssignChange,
  widthClass = 'w-70',
}: ContactSidebarProps) {
  const tSidebar = useTranslations('Inbox.sidebar');
  const tNotes = useTranslations('Contacts.detailView.notesTab');
  const tThread = useTranslations('Inbox.messageThread');
  const showStage = useStageLabel();

  const { accountId, user } = useAuth();
  const [copied, setCopied] = useState(false);
  // Each customer's own draft: the panel stays mounted from chat to chat,
  // and a note typed for one must never be saved on the next.
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [addingNoteFor, setAddingNoteFor] = useState<string | null>(null);

  // Deals and notes are in the session cache per chat and contact
  // (lib/inbox/contact-panel.ts): a revisit shows them at once, and
  // every showing revalidates. The Inbox starts both on the click, so
  // these join that read rather than waiting for the full row.
  const contactId = contact?.id ?? null;
  const newNote = contactId ? (noteDrafts[contactId] ?? '') : '';
  const addingNote = contactId !== null && addingNoteFor === contactId;
  const setNewNote = (text: string) => {
    if (contactId) setNoteDrafts((prev) => ({ ...prev, [contactId]: text }));
  };
  const dealsKey = panelPartKey(
    accountId,
    user?.id,
    conversationId,
    'deals',
    contactId
  );
  const notesKey = panelPartKey(
    accountId,
    user?.id,
    conversationId,
    'notes',
    contactId
  );
  const { data: deals = [] } = useSessionQuery(dealsKey, () =>
    fetchPanelDeals(contactId as string)
  );
  const { data: notes = [], refresh: refreshNotes } = useSessionQuery(
    notesKey,
    () => fetchPanelNotes(contactId as string)
  );
  // A note the staff assistant saved while this chat was open under it.
  useEffect(() => {
    const onNote = (e: Event) => {
      if ((e as CustomEvent<string>).detail === contactId) void refreshNotes();
    };
    window.addEventListener(CONTACT_NOTE_ADDED_EVENT, onNote);
    return () => window.removeEventListener(CONTACT_NOTE_ADDED_EVENT, onNote);
  }, [contactId, refreshNotes]);

  const handleCopyPhone = useCallback(async () => {
    if (!contact?.phone) return;
    await navigator.clipboard.writeText(contact.phone);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    // Dep is the whole `contact` object (not `contact?.phone`) so the
    // React Compiler's inference agrees with the manual dep list —
    // fixes the `preserve-manual-memoization` lint error.
  }, [contact]);

  const handleAddNote = useCallback(async () => {
    if (!contact || !newNote.trim()) return;
    if (!accountId) return;
    const target = contact.id;
    setAddingNoteFor(target);

    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;

    const { data, error } = await supabase
      .from('contact_notes')
      .insert({
        contact_id: target,
        account_id: accountId,
        user_id: user?.id,
        note_text: newNote.trim(),
      })
      .select()
      .single();

    if (!error && data) {
      // Into the cached notes, so a revisit never shows the note gone. A
      // read already in flight may predate the insert: read again, and
      // its answer supersedes the older one's.
      const patched =
        notesKey &&
        sessionCache.update<ContactNote[]>(notesKey, (prev) =>
          prependNote(prev, data as ContactNote)
        );
      if (!patched || (notesKey && sessionCache.isFetching(notesKey))) {
        void refreshNotes();
      }
      // What was typed since stays.
      setNoteDrafts((prev) =>
        prev[target] === newNote ? { ...prev, [target]: '' } : prev
      );
    }
    setAddingNoteFor((id) => (id === target ? null : id));
  }, [contact, newNote, accountId, notesKey, refreshNotes]);

  if (!contact) {
    return (
      <div
        className={cn(
          'border-wa-divider bg-wa-panel flex h-full items-center justify-center border-s',
          widthClass
        )}
      >
        <p className="text-wa-text-secondary text-sm">
          {tThread('selectConversation')}
        </p>
      </div>
    );
  }

  const displayName = contact.name || contact.phone;

  // WhatsApp's "Contact info" drawer: white sections on a grey ground,
  // the gaps between them doing the work of dividers.
  return (
    <div
      className={cn(
        'border-wa-divider bg-wa-section-gap flex h-full flex-col border-s',
        widthClass
      )}
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 pb-4">
          {notice}
          {conversationId && (
            <HrPanel
              key={conversationId}
              conversationId={conversationId}
              inboxDepartment={inboxDepartment}
              contactName={displayName}
              assignedAgentId={assignedAgentId}
              onAssignChange={onAssignChange}
            />
          )}
          {/* Contact Info */}
          <section className="bg-wa-panel flex flex-col items-center px-5 pt-6 pb-4 text-center">
            <ContactAvatar contact={contact} name={displayName} size={88} />
            <h3 className="text-wa-text mt-3 max-w-full truncate text-lg">
              <bdi>{displayName}</bdi>
            </h3>
            {contact.opted_out_at && (
              <span
                title={tSidebar('optedOutHint')}
                className="bg-destructive/10 text-destructive mt-1.5 inline-flex max-w-full items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
              >
                <span className="truncate">
                  {tSidebar('optedOut', {
                    date: format(new Date(contact.opted_out_at), 'MMM d, yyyy'),
                  })}
                </span>
              </span>
            )}
            {contact.company && (
              <p className="text-wa-text-secondary max-w-full truncate text-sm">
                {contact.company}
              </p>
            )}

            <div className="mt-3 w-full space-y-0.5">
              <button
                onClick={handleCopyPhone}
                className="text-wa-text hover:bg-wa-row-hover flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors"
              >
                <Phone className="text-wa-icon h-4 w-4 shrink-0" />
                <span className="flex-1 truncate text-start">
                  <span dir="ltr">{contact.phone}</span>
                </span>
                {copied ? (
                  <Check className="text-wa-green h-3.5 w-3.5" />
                ) : (
                  <Copy className="text-wa-icon h-3.5 w-3.5" />
                )}
              </button>

              {contact.email && (
                <div className="text-wa-text flex items-center gap-3 rounded-lg px-3 py-2 text-sm">
                  <Mail className="text-wa-icon h-4 w-4 shrink-0" />
                  <span className="truncate">{contact.email}</span>
                </div>
              )}

              <ContactDocumentsRow contactId={contact.id} />
            </div>
          </section>

          {/* Active Deals */}
          <section className="bg-wa-panel px-5 py-4">
            <SectionTitle icon={DollarSign}>{tSidebar('deals')}</SectionTitle>
            <div className="mt-2.5 space-y-2">
              {deals.length === 0 ? (
                <p className="text-wa-text-secondary text-xs">
                  {tSidebar('noDeals')}
                </p>
              ) : (
                deals.map((deal) => (
                  <div
                    key={deal.id}
                    className="bg-wa-search rounded-lg px-3 py-2"
                  >
                    <p className="text-wa-text text-sm font-medium">
                      {deal.title}
                    </p>
                    <div className="text-wa-text-secondary mt-1 flex items-center justify-between text-xs">
                      <span className="tabular-nums">
                        {formatCurrency(deal.value, deal.currency ?? undefined)}
                      </span>
                      {deal.stage && (
                        <span
                          // The stage colour is a dot, not the text: an
                          // admin-picked colour as text failed contrast
                          // (2.8:1 for blue on the dark panel).
                          className="bg-card text-wa-text inline-flex min-w-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-xs"
                        >
                          <span
                            aria-hidden
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: deal.stage.color }}
                          />
                          <span className="truncate">
                            {showStage(deal.stage.name)}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* Smart insights (docs/jev-insights.md): lead signals are a
              sales tool, never shown for an HR chat. */}
          {showsSalesInsights({ hrScreen: false, inboxDepartment }) && (
            <CustomerInsightsCard
              conversation={conversation}
              tone="wa"
              frame={(title, body) => (
                <section className="bg-wa-panel px-5 py-4">
                  <SectionTitle icon={Sparkles}>{title}</SectionTitle>
                  <div className="mt-2.5">{body}</div>
                </section>
              )}
            />
          )}

          {/* Conversion chance (migration 387): a sales tool beside the
              insights, on demand only; never for an HR chat. Keyed by
              the chat so a switch never shows the last chat's check. */}
          {showsSalesInsights({ hrScreen: false, inboxDepartment }) && (
            <ConversionChanceCard
              key={`conversion-${conversationId ?? ''}`}
              conversationId={conversationId}
              tone="wa"
              frame={(title, body) => (
                <section className="bg-wa-panel px-5 py-4">
                  <SectionTitle icon={Gauge}>{title}</SectionTitle>
                  <div className="mt-2.5">{body}</div>
                </section>
              )}
            />
          )}

          {/* Deal rooms (module 014c) */}
          <DealRoomLinks
            key={`rooms-${contact.id}`}
            contact={{
              id: contact.id,
              name: contact.name ?? null,
              phone: contact.phone ?? null,
              company: contact.company ?? null,
            }}
            tone="wa"
            frame={(title, body) => (
              <section className="bg-wa-panel px-5 py-4">
                <SectionTitle icon={Handshake}>{title}</SectionTitle>
                <div className="mt-2.5">{body}</div>
              </section>
            )}
          />

          {/* Journey + consent (module 016) */}
          <ContactJourneySections
            key={contact.id}
            contactId={contact.id}
            SectionTitle={SectionTitle}
          />

          {/* Notes */}
          <section className="bg-wa-panel px-5 py-4">
            <SectionTitle icon={StickyNote}>{tSidebar('notes')}</SectionTitle>
            <div className="mt-2.5">
              <div className="flex items-end gap-2">
                <textarea
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder={tSidebar('addNotePlaceholder')}
                  rows={2}
                  className="bg-wa-search text-wa-text placeholder:text-wa-text-secondary focus-visible:ring-wa-teal/40 flex-1 resize-none rounded-lg border-0 px-3 py-2 text-xs outline-none focus-visible:ring-2"
                />
                <Button
                  size="sm"
                  className="bg-wa-green text-wa-green-fg hover:bg-wa-green/90 h-8 w-8 shrink-0 rounded-full p-0"
                  aria-label={tNotes('save')}
                  onClick={handleAddNote}
                  disabled={!newNote.trim() || addingNote}
                >
                  <Plus className="h-4 w-4" />
                </Button>
              </div>

              <div className="mt-2 space-y-2">
                {notes.map((note) => (
                  <div
                    key={note.id}
                    className="bg-wa-search rounded-lg px-3 py-2"
                  >
                    <p className="text-wa-text text-xs whitespace-pre-wrap">
                      {note.note_text}
                    </p>
                    <p className="text-wa-text-secondary mt-1 text-xs">
                      {format(new Date(note.created_at), 'MMM d, yyyy HH:mm')}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}

/** A drawer section's heading, in WhatsApp's quiet grey. */
function SectionTitle({
  icon: Icon,
  children,
}: {
  icon: typeof Phone;
  children: React.ReactNode;
}) {
  return (
    <div className="text-wa-text-secondary flex items-center gap-2 text-sm">
      <Icon className="h-3.5 w-3.5" />
      {children}
    </div>
  );
}
