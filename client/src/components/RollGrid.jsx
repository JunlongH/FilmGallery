import React from 'react';
import { useNavigate } from 'react-router-dom';
import LazyImage from './common/LazyImage';
import { buildUploadUrl, deleteRoll } from '../api';
import { useQueryClient } from '@tanstack/react-query';
import HorizontalScroller from './HorizontalScroller';
import { handleRollDeleteError, handleRollDeleteResponse } from '../lib/rollDeleteOutcome.cjs';
import { refreshPhotoVisibility } from '../lib/photoVisibility';

function RollGridInner({ rolls = [], horizontal = false }) {
  const nav = useNavigate();
  const queryClient = useQueryClient();

  function resolveFilmName(roll) {
    if (!roll) return 'Unknown film';
    const name = roll.film_name_joined || (roll.film && roll.film.name) || roll.film_type || roll.filmName || (typeof roll.film === 'string' ? roll.film : null) || null;
    return name || 'Unknown film';
  }

  async function onDeleteRoll(roll, e) {
    e.stopPropagation();
    const { id, title } = roll;
    const name = title ? `“${title}” (#${id})` : `roll #${id}`;
    if (!window.confirm(`Permanently delete ${name} and all its photos, including those in Recently Deleted? This removes registered files used only by this roll. Shared files are kept.`)) return;
    const refreshRelatedData = () => refreshPhotoVisibility(queryClient, false, ['filmItems', 'stats-costs', 'stats-inventory']);
    try {
      const res = await deleteRoll(id);
      const outcome = handleRollDeleteResponse(res, refreshRelatedData);
      if (outcome === 'not-found') {
        alert('Roll not found. Nothing was deleted.');
      } else if (outcome === 'invalid') {
        alert('Delete failed: the server returned an invalid result.');
      }
    } catch (err) {
      console.error(err);
      const outcome = handleRollDeleteError(err, refreshRelatedData);
      alert(outcome === 'not-found' ? 'Roll not found. Nothing was deleted.' : 'Delete failed: ' + (err?.message || err));
    }
  }

  if (!rolls || rolls.length === 0) {
    return <div className="text-zinc-400 dark:text-zinc-500" style={{ padding: '40px', textAlign: 'center' }}>No rolls found.</div>;
  }

  const content = (
    <div style={{ display: 'grid', gridTemplateColumns: horizontal ? undefined : 'repeat(auto-fill, minmax(240px, 1fr))', gap: horizontal ? 0 : 16 }}>
      {rolls.map(r => (
        <div
          key={r.id}
          className="card"
          onClick={()=>nav(`/rolls/${r.id}`)}
          style={horizontal ? { width: 280, minWidth: 280, height: '100%', cursor: 'pointer' } : undefined}
        >
          <button className="card-delete btn btn-danger btn-sm" onClick={(e)=>onDeleteRoll(r, e)} aria-label={`Delete roll ${r.title || 'Untitled'}`}>Delete</button>
          <div className="card-cover">
            {(r.coverPath || r.cover_photo) ? (
              (() => {
                const cover = r.coverPath || r.cover_photo;
                const url = buildUploadUrl(cover);
                return (
                  <LazyImage
                    src={url}
                    alt="cover"
                    aspectRatio="3/2"
                    className="w-full h-full"
                    objectFit="cover"
                    fadeInDuration={0.3}
                  />
                );
              })()
            ) : (
              <div style={{ color:'#999' }}>No cover</div>
            )}
            <div className="card-overlay">
              <div className="card-title">{r.title || 'Untitled'}</div>
              <div className="card-meta">{(r.start_date ? r.start_date : '')}{r.end_date && r.end_date !== r.start_date ? ` — ${r.end_date}` : ''}</div>
              <div className="card-meta muted">{resolveFilmName(r)}</div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );

  if (horizontal) {
    return (
      <HorizontalScroller height={330} padding={8} loop={rolls.length >= 4} showEdges={rolls.length >= 4}>
        {rolls.map(r => (
          <div
            key={r.id}
            className="card"
            onClick={()=>nav(`/rolls/${r.id}`)}
            style={{ width: 320, minWidth: 320, height: '100%', cursor: 'pointer' }}
          >
            <button className="card-delete btn btn-danger btn-sm" onClick={(e)=>onDeleteRoll(r, e)} aria-label={`Delete roll ${r.title || 'Untitled'}`}>Delete</button>
            <div className="card-cover">
              {(r.coverPath || r.cover_photo) ? (
                (() => {
                  const cover = r.coverPath || r.cover_photo;
                  const url = buildUploadUrl(cover);
                  return (
                    <LazyImage
                      src={url}
                      alt="cover"
                      aspectRatio="3/2"
                      className="w-full h-full"
                      objectFit="cover"
                      fadeInDuration={0.3}
                    />
                  );
                })()
              ) : (
                <div style={{ color:'#999' }}>No cover</div>
              )}
              <div className="card-overlay">
                <div className="card-title">{r.title || 'Untitled'}</div>
                <div className="card-meta">{(r.start_date ? r.start_date : '')}{r.end_date && r.end_date !== r.start_date ? ` — ${r.end_date}` : ''}</div>
                <div className="card-meta muted">{resolveFilmName(r)}</div>
              </div>
            </div>
          </div>
        ))}
      </HorizontalScroller>
    );
  }
  return content;
}

export default React.memo(RollGridInner);
