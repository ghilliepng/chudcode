/**
 * Draw mode opened from outside the preview (composer attachments, the browser pane, the
 * before / after slider): the same viewer and editor as Draw on image in the preview.
 */
import React from 'react';
import type { ChatFileAttachment } from '../../shared/types';
import { ImageAnnotator } from './ImageAnnotator';
import { MediaPreviewDialog } from './MediaPreviewDialog';

export { toLocalPath } from './ImageAnnotator';

interface Props {
  src: string;
  name?: string;
  onAttach: (attachment: ChatFileAttachment) => void;
  onClose: () => void;
}

export const ImageAnnotateModal: React.FC<Props> = ({ src, name, onAttach, onClose }) => (
  <MediaPreviewDialog
    ariaLabel="Draw on image"
    onClose={onClose}
    closeOnEmptyArea={false}
    dialogDataAttr="annotate"
  >
    <ImageAnnotator
      src={src}
      name={name}
      onAttach={(attachment) => {
        onAttach(attachment);
        onClose();
      }}
      onCancel={onClose}
    />
  </MediaPreviewDialog>
);
