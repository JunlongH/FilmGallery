import React, { useLayoutEffect, useRef } from 'react';

export default function ViewerPhotoInfo({ photo, onClose }) {
  const dialogRef = useRef(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const date = photo.effective_date_taken ?? photo.date_taken ?? photo.taken_at;
  const time = photo.effective_time_taken ?? photo.time_taken;
  const fields = [
    ['拍摄时间', date && time && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date + ' ' + time : date],
    ['相机', photo.effective_camera !== undefined ? photo.effective_camera : photo.camera],
    ['镜头', photo.effective_lens !== undefined ? photo.effective_lens : photo.lens],
    ['光圈', photo.aperture],
    ['快门', photo.shutter_speed],
    ['ISO', photo.iso],
    ['图像尺寸', photo.width && photo.height ? photo.width + ' × ' + photo.height : null],
  ].filter(([, value]) => value != null && value !== '');

  return (
    <dialog ref={dialogRef} role="dialog" aria-label="照片信息" onCancel={onClose}
      className="m-auto w-80 max-w-[90vw] rounded-xl border border-zinc-700 bg-zinc-900 p-5 text-zinc-100 shadow-xl backdrop:bg-black/60">
      <header className="mb-4 flex items-center justify-between">
        <h2 className="font-semibold">照片信息</h2>
        <button type="button" className="iv-btn" aria-label="关闭照片信息" onClick={onClose}>关闭</button>
      </header>
      {fields.length ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
          {fields.map(([label, value]) => <React.Fragment key={label}>
            <dt className="text-zinc-400">{label}</dt>
            <dd className="break-words">{value}</dd>
          </React.Fragment>)}
        </dl>
      ) : <p className="text-sm text-zinc-400">此照片暂无拍摄信息。</p>}
    </dialog>
  );
}
