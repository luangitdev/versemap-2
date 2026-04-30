import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useQuery } from '@tanstack/react-query';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search, Plus, Loader2, Music } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import SongCard from '@/components/songs/SongCard';
import { motion } from 'framer-motion';

export default function SongsLibrary() {
  const [search, setSearch] = useState('');

  const { data: songs = [], isLoading } = useQuery({
    queryKey: ['songs'],
    queryFn: () => base44.entities.Song.list('-created_date'),
  });

  const filtered = songs.filter(s =>
    s.title?.toLowerCase().includes(search.toLowerCase()) ||
    s.artist?.toLowerCase().includes(search.toLowerCase()) ||
    s.key?.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-heading font-bold">Biblioteca de Músicas</h1>
          <p className="text-muted-foreground mt-1">{songs.length} músicas cadastradas</p>
        </div>
        <Link to="/add-song">
          <Button className="gap-2">
            <Plus className="w-4 h-4" /> Nova Música
          </Button>
        </Link>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input
          placeholder="Buscar por título, artista ou tonalidade..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-10"
        />
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : filtered.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-12 text-center">
            <Music className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">
              {search ? 'Nenhuma música encontrada para essa busca' : 'Nenhuma música cadastrada ainda'}
            </p>
            {!search && (
              <Link to="/add-song">
                <Button className="mt-4 gap-2" size="sm">
                  <Plus className="w-4 h-4" /> Adicionar Música
                </Button>
              </Link>
            )}
          </CardContent>
        </Card>
      ) : (
        <motion.div className="grid md:grid-cols-2 gap-3" layout>
          {filtered.map((song, i) => (
            <SongCard key={song.id} song={song} index={i} />
          ))}
        </motion.div>
      )}
    </div>
  );
}