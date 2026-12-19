import { useId } from 'react';
import type { Stage } from './workbench';

// Three slices of the same dock as the website illustration, drawn at console scale.
export function StageArt({ stage }: { stage: Stage }) {
  const uid = 'dock' + useId().replace(/:/g, '');
  const paint = (id: string) => 'url(#' + uid + id + ')';
  return (
    <svg className={'kb-stage-art kb-art-' + stage} aria-hidden="true" viewBox="0 0 144 118" fill="none">
      <defs>
        <linearGradient id={uid + 'rim'}>
          <stop stopColor="var(--dock-strong)" />
          <stop offset=".14" stopColor="var(--dock-light)" />
          <stop offset=".47" stopColor="var(--dock-mid)" />
          <stop offset=".51" stopColor="var(--dock-light)" />
          <stop offset=".56" stopColor="var(--dock-mid)" />
          <stop offset="1" stopColor="var(--dock-strong)" />
        </linearGradient>
        <linearGradient id={uid + 'face'} x2=".2" y2="1">
          <stop stopColor="white" />
          <stop offset="1" stopColor="var(--dock-pale)" />
        </linearGradient>
        <linearGradient id={uid + 'glass'} x2=".74" y2="1">
          <stop stopColor="var(--dock-light)" />
          <stop offset=".5" stopColor="var(--dock-mid)" />
          <stop offset="1" stopColor="var(--dock-strong)" />
        </linearGradient>
        <linearGradient id={uid + 'screen'} x2=".32" y2="1">
          <stop stopColor="#465691" />
          <stop offset="1" stopColor="#19264a" />
        </linearGradient>
        <radialGradient id={uid + 'shadow'}>
          <stop stopColor="var(--dock-strong)" stopOpacity=".48" />
          <stop offset="1" stopColor="var(--dock-mid)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="72" cy="83" rx="71" ry="34" fill={paint('shadow')} />
      <g strokeLinejoin="round">
        <path
          d="M20 66v9q0 3 5 6l41 22q6 3 12 0l41-22q5-3 5-6v-9L72 91Z"
          fill={paint('rim')}
          stroke="var(--dock-mid)"
        />
        <path d="M20 70q0 3 5 6l41 22q6 3 12 0l41-22q5-3 5-6" stroke="#e0fcff" strokeWidth="1.5" />
        <path
          d="m25 61 41-22q6-3 12 0l41 22q10 5 0 10L78 93q-6 3-12 0L25 71q-10-5 0-10Z"
          fill={paint('face')}
          stroke="var(--dock-light)"
          strokeWidth="1.6"
        />
        <path
          d="m35 63 33-18q4-2 8 0l33 18q6 3 0 6L76 87q-4 2-8 0L35 69q-6-3 0-6Z"
          fill="var(--dock-pale)"
          stroke="var(--dock-light)"
        />
        <ellipse cx="72" cy="66" rx="35" ry="14" fill={paint('shadow')} />
        {stage === 'dev' && (
          <g transform="matrix(.95 .32 0 1 43 7)">
            <rect
              x="5"
              y="-3"
              width="60"
              height="47"
              rx="6"
              fill={paint('rim')}
              stroke="var(--dock-mid)"
              strokeWidth="1.5"
            />
            <rect width="60" height="47" rx="6" fill={paint('screen')} stroke="var(--dock-mid)" strokeWidth="2" />
            <path d="M1 12h58" stroke="#7189dc" />
            <circle cx="7" cy="6" r="1.7" fill="#ff99ac" />
            <circle cx="13" cy="6" r="1.7" fill="#ffdf9a" />
            <circle cx="19" cy="6" r="1.7" fill="#5affde" />
            <path d="m12 21 7 6-7 6m12 0h10" strokeWidth="3.6" strokeLinecap="round" stroke="#edffff" />
            <path d="M36 21H48M36 27H52" strokeWidth="2.4" strokeLinecap="round" stroke="#7cb8ff" />
          </g>
        )}
        {stage === 'test' && (
          <g>
            <path
              d="m60 14 30-10q5-2 5 4v43q0 5-4 7L60 70q-6 2-6-5V22q0-6 6-8Z"
              fill={paint('glass')}
              stroke="var(--dock-mid)"
            />
            <path
              d="M55 12 85 2q5-2 5 4v43q0 5-4 7L55 68q-6 2-6-5V20q0-6 6-8Z"
              fill={paint('face')}
              stroke="var(--dock-mid)"
              strokeWidth="2"
            />
            <path d="m60 13 18-6v7l-18 6Z" fill="var(--dock-mid)" stroke="var(--dock-mid)" strokeWidth="2" />
            <path
              d="m57 29 5-2m6-2 13-5m-24 20 5-2m6-2 13-5m-24 20 5-2m6-2 8-3"
              strokeWidth="3.6"
              strokeLinecap="round"
              stroke="var(--dock-mid)"
            />
            <circle cx="89" cy="54" r="12" fill="#ccf8f7" stroke="var(--dock-strong)" strokeWidth="5" />
            <path d="m98 63 8 8" stroke="var(--dock-strong)" strokeWidth="6" strokeLinecap="round" />
          </g>
        )}
        {stage === 'prod' && (
          <g>
            <path
              d="M78 4q13 9 25 12v18q0 22-25 38-25-16-25-38V16Q65 13 78 4Z"
              fill={paint('rim')}
              stroke="var(--dock-light)"
              strokeWidth="2"
            />
            <path
              d="M72 6q13 9 25 12v18q0 22-25 38-25-16-25-38V18Q59 15 72 6Z"
              fill={paint('glass')}
              stroke="var(--dock-strong)"
              strokeWidth="1.4"
            />
            <path
              d="M72 11q10 7 20 10v15q0 19-20 32-20-13-20-32V21q10-3 20-10Z"
              stroke="#f7ffff"
              strokeOpacity=".77"
              strokeWidth="1.5"
            />
            <path d="M72 25 60 32v14l12 7 12-7V32Zm0 14v14m-12-21 12 7 12-7" stroke="#fff" strokeWidth="3.5" />
          </g>
        )}
      </g>
    </svg>
  );
}
