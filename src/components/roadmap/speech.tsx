/**
 * The fork's text-field dictation (useTextFieldSpeech + controls), on Chud Code's own voice
 * dictation: the mic button is Chud Code's DictationButton, and the text lands at the caret of the
 * field the hook is attached to.
 */
import React, { useMemo, useRef } from 'react';
import { DictationButton, type DictationTarget } from '../DictationButton';
import { insertDictation } from '../../../shared/voice';
import { useRoadmapHost } from './roadmapHost';

export interface TextFieldSpeech {
  readonly owner: string;
  readonly target: DictationTarget;
  readonly disabled: boolean;
}

export function useTextFieldSpeech(input: {
  readonly ownerKey: string;
  readonly text: string;
  readonly textareaRef: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  readonly onTextChange: (text: string) => void;
  readonly disabled?: boolean;
  readonly label?: string;
  readonly environmentId?: unknown;
  readonly projectId?: unknown;
}): TextFieldSpeech {
  const textRef = useRef(input.text);
  textRef.current = input.text;
  const onChangeRef = useRef(input.onTextChange);
  onChangeRef.current = input.onTextChange;
  const base = useRef<{ text: string; start: number; end: number }>({ text: '', start: 0, end: 0 });

  const target = useMemo<DictationTarget>(() => {
    const apply = (spoken: string) => {
      const b = base.current;
      onChangeRef.current(insertDictation(b.text, spoken, b.start, b.end).text);
    };
    return {
      begin: () => {
        const el = input.textareaRef.current;
        const text = textRef.current;
        base.current = {
          text,
          start: el?.selectionStart ?? text.length,
          end: el?.selectionEnd ?? text.length,
        };
      },
      partial: apply,
      final: apply,
      cancel: () => onChangeRef.current(base.current.text),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input.textareaRef]);

  return { owner: `roadmap:${input.ownerKey}`, target, disabled: input.disabled === true };
}

/** Wraps the field; Chud Code shows dictation progress on the mic button, so this only lays out. */
export function TextFieldDictationCover({
  children,
}: {
  speech: TextFieldSpeech;
  inset?: string;
  children?: React.ReactNode;
}) {
  return <div className="relative">{children}</div>;
}

export function TextFieldSpeechControls({ speech, disabled }: { speech: TextFieldSpeech; disabled?: boolean }) {
  const { voice } = useRoadmapHost();
  if (!voice.enabled || disabled || speech.disabled) return null;
  return <DictationButton owner={speech.owner} active={false} voice={voice} target={speech.target} />;
}
