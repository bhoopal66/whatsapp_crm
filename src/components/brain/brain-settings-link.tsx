import Link from 'next/link';
import { Settings } from 'lucide-react';

import { Button } from '@/components/ui/button';

/**
 * Shown to an admin where a screen says the second brain is off: the
 * message names the setting, this goes there. Others only read the
 * message (the switch is an admin's).
 */
export function BrainSettingsLink({ label }: { label: string }) {
  return (
    <Button
      variant="outline"
      size="sm"
      className="mt-3"
      nativeButton={false}
      render={<Link href="/settings?tab=cases" />}
    >
      <Settings className="size-4" />
      {label}
    </Button>
  );
}
