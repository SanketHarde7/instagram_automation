interface ReplyPreviewProps {
  readonly text: string;
  readonly boxed?: boolean;
  readonly meta?: string | undefined;
  readonly placeholder?: string;
}

/**
 * Calm Instagram-style comment reply preview so the user sees how a reply
 * will actually read underneath a reel comment.
 */
export function ReplyPreview({
  text,
  boxed = false,
  meta,
  placeholder = 'Your reply preview will appear here.',
}: ReplyPreviewProps) {
  const trimmed = text.trim();
  const isEmpty = trimmed.length === 0;

  const content = (
    <div className="ig-preview">
      <span className="ig-avatar" aria-hidden="true">
        Y
      </span>
      <div className="ig-content">
        <div className="ig-reply-line">
          <span className="ig-handle">you</span>
          {isEmpty ? <span className="muted">{placeholder}</span> : trimmed}
        </div>
        <span className="ig-meta tabular">
          Just now · Reply{meta ? ` · ${meta}` : ''}
        </span>
      </div>
    </div>
  );

  if (boxed) {
    return <div className="ig-preview-box">{content}</div>;
  }

  return content;
}
