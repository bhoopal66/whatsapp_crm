'use client';

import { useState } from 'react';
import { useParams, usePathname, useSearchParams } from 'next/navigation';

import { CreateDealRoomDialog } from '@/components/deal-rooms/create-dialog';
import { DealRoomsSidebar } from '@/components/deal-rooms/rooms-sidebar';
import { useAuth } from '@/hooks/use-auth';
import { useChatPermissions } from '@/hooks/use-chat-permissions';
import { useDealRooms } from '@/hooks/use-deal-rooms';
import {
  allowedChannelKinds,
  dealRoomOption,
  type NewChannelType,
} from '@/lib/chat/new-channel';
import { isSavedPath } from '@/lib/chat/saved';
import { chatSearchQuery } from '@/lib/chat/search-view';
import { cn } from '@/lib/utils';

import { ChatWorkspaceProvider } from './chat-context';
import { ChatSidebar } from './chat-sidebar';
import { DmPicker } from './dm-picker';
import { NewChannelDialog } from './new-channel-dialog';

/**
 * Sidebar + main pane. On a phone they are two screens: /chat shows the
 * sidebar, /chat/<id> the channel, /chat/saved the saved items and
 * /chat?search=<q> the search results (each header has the back link).
 * The New channel dialog and the DM picker are mounted here, inside the
 * workspace provider; never for a guest.
 */
export function ChatLayout({ children }: { children: React.ReactNode }) {
  const params = useParams<{ channelId?: string; roomId?: string }>();
  const pathname = usePathname();
  const search = chatSearchQuery(useSearchParams());
  const {
    isBankGuest,
    accountId,
    account,
    accountRole,
    workspaces,
    activeWorkspaceId,
  } = useAuth();
  // /chat/rooms (the drill-in list) and /chat/rooms/<id> (a room).
  const inRooms = pathname?.startsWith('/chat/rooms') ?? false;
  // Staff's own list shows no deal rooms, so it does not ask for them.
  const { rooms } = useDealRooms(
    isBankGuest || inRooms ? accountId : null,
    isBankGuest
  );
  const [newChannel, setNewChannel] = useState<NewChannelType | null>(null);
  // A "+" only for a type the role may create (157).
  const { permissions } = useChatPermissions();
  const kinds = isBankGuest ? [] : allowedChannelKinds(permissions.can);
  const [dmOpen, setDmOpen] = useState(false);
  const [dealRoomOpen, setDealRoomOpen] = useState(false);
  // Agents and up open deal rooms (deal_room_create refuses viewers).
  const onCreateDealRoom =
    dealRoomOption(accountRole) === 'open'
      ? () => setDealRoomOpen(true)
      : undefined;
  const activeChannelId = params?.channelId ?? null;
  const activeRoomId = params?.roomId ?? null;
  const mainOpen =
    activeChannelId !== null ||
    activeRoomId !== null ||
    isSavedPath(pathname) ||
    (pathname === '/chat' && search !== null);
  const sidebarClass = cn(
    'w-full shrink-0 lg:w-[336px]',
    mainOpen && 'hidden lg:flex'
  );
  return (
    <ChatWorkspaceProvider>
      <div className="flex h-full min-h-0 w-full overflow-hidden">
        {inRooms ? (
          <DealRoomsSidebar
            rooms={rooms}
            activeRoomId={activeRoomId}
            workspaceName={
              workspaces.find((w) => w.accountId === activeWorkspaceId)?.name ??
              account?.name ??
              ''
            }
            onCreateDealRoom={onCreateDealRoom}
            className={sidebarClass}
          />
        ) : (
          <ChatSidebar
            activeChannelId={activeChannelId}
            rooms={rooms}
            onNewChannel={Object.fromEntries(
              kinds.map((kind) => [kind, () => setNewChannel(kind)])
            )}
            onNewDm={isBankGuest ? undefined : () => setDmOpen(true)}
            className={sidebarClass}
          />
        )}
        <div
          className={cn(
            'bg-background min-w-0 flex-1',
            !mainOpen && 'hidden lg:block'
          )}
        >
          {children}
        </div>
      </div>
      {!isBankGuest && (
        <>
          <NewChannelDialog
            type={newChannel}
            onClose={() => setNewChannel(null)}
          />
          <CreateDealRoomDialog
            open={dealRoomOpen}
            onOpenChange={setDealRoomOpen}
          />
          <DmPicker open={dmOpen} onOpenChange={setDmOpen} />
        </>
      )}
    </ChatWorkspaceProvider>
  );
}
