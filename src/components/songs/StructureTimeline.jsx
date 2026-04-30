import React from 'react';
import { Badge } from '@/components/ui/badge';

const sectionBgColors = {
  'introdução': 'bg-chart-3',
  'verso': 'bg-chart-1',
  'pré-refrão': 'bg-chart-4',
  'refrão': 'bg-chart-2',
  'ponte': 'bg-chart-5',
  'interlúdio': 'bg-muted-foreground',
  'solo': 'bg-accent',
  'ministração': 'bg-primary',
  'encerramento': 'bg-destructive',
};

function getColor(section) {
  const lower = section.toLowerCase();
  for (const [key, value] of Object.entries(sectionBgColors)) {
    if (lower.includes(key)) return value;
  }
  return 'bg-muted-foreground';
}

export function StructureTimeline({ structure }) {
  if (!structure?.length) return null;

  return (
    <div className="flex gap-1 overflow-x-auto pb-2">
      {structure.map((sec, i) => (
        <div key={i} className="flex flex-col items-center min-w-[60px]">
          <div className={`w-full h-2 rounded-full ${getColor(sec.section)} opacity-80`} />
          <span className="text-[10px] text-muted-foreground mt-1 text-center leading-tight">
            {sec.section}
          </span>
          <span className="text-[9px] text-muted-foreground/60">
            {sec.start_time}
          </span>
        </div>
      ))}
    </div>
  );
}

export default StructureTimeline;
