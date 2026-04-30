import React from 'react';
import { Link } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Music, Plus, ListMusic, ArrowRight, Loader2 } from 'lucide-react';
import { motion } from 'framer-motion';
import SongCard from '@/components/songs/SongCard';

export default function Home() {
  const { data: songs = [], isLoading: loadingSongs } = useQuery({
    queryKey: ['songs'],
    queryFn: () => base44.entities.Song.list('-created_date', 6)
  });

  const { data: setlists = [], isLoading: loadingSetlists } = useQuery({
    queryKey: ['setlists'],
    queryFn: () => base44.entities.Setlist.list('-created_date', 3)
  });

  return (
    <div className="space-y-8">
      <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}>
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl md:text-4xl font-heading font-bold">Verse Map</h1>
            <p className="text-muted-foreground mt-1">Gerencie músicas e setlists do ministério de louvor</p>
          </div>
          <div className="flex gap-2">
            <Link to="/add-song">
              <Button className="gap-2">
                <Plus className="w-4 h-4" /> Nova Música
              </Button>
            </Link>
            <Link to="/setlists">
              <Button variant="outline" className="gap-2">
                <ListMusic className="w-4 h-4" /> Setlists
              </Button>
            </Link>
          </div>
        </div>
      </motion.div>

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[
        { label: 'Músicas', value: songs.length, icon: Music, color: 'text-primary' },
        { label: 'Setlists', value: setlists.length, icon: ListMusic, color: 'text-accent' }].
        map((stat, i) =>
        <motion.div key={stat.label} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.1 }}>
            <Card className="border-border/50">
              <CardContent className="p-4 flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-muted flex items-center justify-center">
                  <stat.icon className={`w-5 h-5 ${stat.color}`} />
                </div>
                <div>
                  <p className="text-2xl font-heading font-bold">{stat.value}</p>
                  <p className="text-xs text-muted-foreground">{stat.label}</p>
                </div>
              </CardContent>
            </Card>
          </motion.div>
        )}
      </div>

      {/* Recent Songs */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-heading font-semibold">Músicas Recentes</h2>
          <Link to="/songs" className="text-sm text-primary hover:underline flex items-center gap-1">
            Ver todas <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        {loadingSongs ?
        <div className="flex justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div> :
        songs.length === 0 ?
        <Card className="border-dashed">
            <CardContent className="p-8 text-center">
              <Music className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
              <p className="text-muted-foreground">Nenhuma música cadastrada</p>
              <Link to="/add-song">
                <Button className="mt-4 gap-2" size="sm">
                  <Plus className="w-4 h-4" /> Adicionar Primeira Música
                </Button>
              </Link>
            </CardContent>
          </Card> :

        <div className="grid md:grid-cols-2 gap-3">
            {songs.map((song, i) =>
          <SongCard key={song.id} song={song} index={i} />
          )}
          </div>
        }
      </div>

      {/* Recent Setlists */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-heading font-semibold">Setlists Recentes</h2>
          <Link to="/setlists" className="text-sm text-primary hover:underline flex items-center gap-1">
            Ver todos <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
        {loadingSetlists ?
        <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div> :
        setlists.length === 0 ?
        <Card className="border-dashed">
            <CardContent className="p-8 text-center">
              <ListMusic className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
              <p className="text-muted-foreground">Nenhum setlist criado</p>
              <Link to="/setlists">
                <Button className="mt-4 gap-2" size="sm" variant="outline">
                  <Plus className="w-4 h-4" /> Criar Primeiro Setlist
                </Button>
              </Link>
            </CardContent>
          </Card> :

        <div className="grid md:grid-cols-3 gap-3">
            {setlists.map((setlist, i) =>
          <motion.div key={setlist.id} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
                <Link to={`/setlists/${setlist.id}`}>
                  <Card className="hover:shadow-md transition-all cursor-pointer border-border/50 hover:border-primary/30">
                    <CardContent className="p-4">
                      <h3 className="font-heading font-semibold">{setlist.name}</h3>
                      <p className="text-sm text-muted-foreground mt-1">
                        {setlist.song_ids?.length || 0} músicas
                      </p>
                      <div className="flex items-center gap-2 mt-2">
                        {setlist.date &&
                    <Badge variant="outline" className="text-xs">{setlist.date}</Badge>
                    }
                        <Badge variant="secondary" className="text-xs capitalize">{setlist.status || 'draft'}</Badge>
                      </div>
                    </CardContent>
                  </Card>
                </Link>
              </motion.div>
          )}
          </div>
        }
      </div>
    </div>);

}