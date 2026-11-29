'use client';

/**
 * The desk's file picker: the app's Button opens the system dialog, and
 * the chosen file's name (with a remove button) shows beside it. The
 * browser's own "Choose file" control never appears.
 */
import { useRef, useState } from 'react';
import { Camera, Paperclip, UploadCloud, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';

export function DeskFilePicker({
  id,
  file,
  accept,
  onChange,
  disabled,
}: {
  id: string;
  file: File | null;
  accept: string;
  onChange: (file: File | null) => void;
  disabled?: boolean;
}) {
  const t = useTranslations('DeskForms');
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <input
        ref={input}
        id={id}
        type="file"
        accept={accept}
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const picked = e.target.files?.[0] ?? null;
          // Cleared so the same file can be chosen again after removing it.
          e.target.value = '';
          onChange(picked);
        }}
      />
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <Paperclip aria-hidden className="size-4" />
        {file ? t('file.change') : t('file.choose')}
      </Button>
      {file ? (
        <span className="flex min-w-0 items-center gap-1 text-sm">
          <span className="truncate" title={file.name}>
            {file.name}
          </span>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('file.remove')}
            disabled={disabled}
            onClick={() => onChange(null)}
          >
            <X aria-hidden className="size-4" />
          </Button>
        </span>
      ) : (
        <span className="text-muted-foreground text-xs">{t('file.none')}</span>
      )}
    </div>
  );
}

/**
 * The Upload screen's picker: several files at once, by dropping them on
 * the zone, choosing them, or taking a photo with the phone's camera.
 * Same rule as above: the browser's own file control never shows, only
 * the app's buttons and a drop zone.
 */
export function DeskFileDropzone({
  id,
  accept,
  onFiles,
  disabled,
}: {
  id: string;
  accept: string;
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}) {
  const t = useTranslations('DeskUpload');
  const pick = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const take = (list: FileList | null) => {
    if (list && list.length > 0) onFiles(Array.from(list));
  };
  return (
    <div
      onDragOver={(e) => {
        if (disabled) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled) take(e.dataTransfer.files);
      }}
      className={`flex flex-col items-center gap-3 rounded-lg border-2 border-dashed p-4 text-center ${
        over ? 'border-primary bg-primary/5' : 'border-input bg-card-2'
      }`}
    >
      <input
        ref={pick}
        id={id}
        type="file"
        multiple
        accept={accept}
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          take(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={camera}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          take(e.target.files);
          e.target.value = '';
        }}
      />
      <UploadCloud aria-hidden className="text-muted-foreground size-6" />
      <p className="text-sm">{t('drop.title')}</p>
      <p className="text-muted-foreground text-xs">{t('drop.hint')}</p>
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => pick.current?.click()}
        >
          <Paperclip aria-hidden className="size-4" />
          {t('drop.choose')}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => camera.current?.click()}
        >
          <Camera aria-hidden className="size-4" />
          {t('drop.camera')}
        </Button>
      </div>
    </div>
  );
}
