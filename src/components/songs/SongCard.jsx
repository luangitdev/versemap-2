import React from 'react';
import { Link } from 'react-router-dom';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Music, Clock, Gauge, Loader2 } from 'lucide-react';
import { motion } from 'framer-motion';

export default function SongCard({ song, index = 0 }) {
  const structure = song.edited_structure?.length > 0 ? song.edited_structure : song.original_structure;
  const sectionCount = structure?.length || 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.05 }}
    >
      <Link to={`/songs/${song.id}`}>
        <Card className="overflow-hidden hover:shadow-lg transition-all duration-300 group cursor-pointer border-border/50 hover:border-primary/30">
          <div className="flex gap-4 p-4">
            <div className="w-20 h-20 md:w-24 md:h-24 rounded-lg overflow-hidden bg-muted flex-shrink-0">
              {song.thumbnail_url ? (
                <img
                  src={song.thumbnail_url}
                  alt={song.title}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  <Music className="w-8 h-8 text-muted-foreground" />
                </div>
              )}
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="font-heading font-semibold truncate group-hover:text-primary transition-colors">
                {song.title}
              </h3>
              <p className="text-sm text-muted-foreground truncate">{song.artist || 'Artista desconhecido'}</p>
              <div className="flex flex-wrap gap-2 mt-2">
                {song.status === 'processing' && (
                  <Badge variant="secondary" className="text-xs gap-1">
                    <Loader2 className="w-3 h-3 animate-spin" /> Processando
                  </Badge>
                )}
                {song.key && (
                  <Badge variant="outline" className="text-xs">Tom: {song.key}</Badge>
                )}
                {song.bpm && (
                  <Badge variant="outline" className="text-xs gap-1">
                    <Gauge className="w-3 h-3" /> {song.bpm} BPM
                  </Badge>
                )}
                {song.duration && (
                  <Badge variant="outline" className="text-xs gap-1">
                    <Clock className="w-3 h-3" /> {song.duration}
                  </Badge>
                )}
                {sectionCount > 0 && (
                  <Badge variant="secondary" className="text-xs">
                    {sectionCount} seções
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </Card>
      </Link>
    </motion.div>
  );
}