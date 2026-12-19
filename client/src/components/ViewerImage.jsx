import React, { forwardRef, useEffect, useState } from 'react';

const ViewerImage = forwardRef(function ViewerImage({ src, previewSrc, eager, ...props }, ref) {
  const [readyUrl, setReadyUrl] = useState(null);
  const [failedPreview, setFailedPreview] = useState(null);
  const previewFailed = Boolean(previewSrc && previewSrc === failedPreview);

  useEffect(() => {
    if (!src || eager || previewFailed || previewSrc === src) return;
    let active = true;
    let image;
    const timer = setTimeout(() => {
      if (!previewSrc) {
        setReadyUrl(src);
        return;
      }
      image = new Image();
      image.src = src;
      image.decode().then(() => {
        if (active) setReadyUrl(src);
      }).catch(() => {});
    }, 140);
    return () => {
      active = false;
      clearTimeout(timer);
      image?.removeAttribute('src');
    };
  }, [src, previewSrc, previewFailed, eager]);

  const displayed = eager || readyUrl === src || previewFailed ? src : previewSrc;
  return <img {...props} ref={ref} src={displayed || undefined}
    onError={displayed && displayed !== src ? () => setFailedPreview(displayed) : undefined} />;
});

export default ViewerImage;
