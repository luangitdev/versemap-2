import React, { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ArrowLeft, Key, Gauge, Clock, Music, Youtube, Loader2
} from 'lucide-react';
import StructureTimeline from '@/components/songs/StructureTimeline';

export default function SetlistView() {
  const parts = window.location.pathname.split('/');
  const setlistId = parts[parts.length - 2];
  const navigate = useNavigate();

  const { data: setlist, isLoading: loadingSetlist } = useQuery({
    queryKey: ['setlist', setlistId],
    queryFn: () => base44.entities.Setlist.list().then(s => s.find(sl => sl.id === setlistId)),
    enabled: !!setlistId,
  });

  const { data: allSongs = [] } = useQuery({
    queryKey: ['songs'],
    queryFn: () => base44.entities.Song.list(),
  });

  const setlistSongs = useMemo(() => {
    if (!setlist?.song_ids || !allSongs.length) return [];
    return setlist.song_ids.map(id => allSongs.find(s => s.id === id)).filter(Boolean);
  }, [setlist, allSongs]);

  if (loadingSetlist) {
    return <div className="flex justify-center py-24"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>;
  }

  if (!setlist) {
    return (
      <div className="text-center py-24">
        <p className="text-muted-foreground">Setlist não encontrado</p>
        <Button variant="outline" className="mt-4" onClick={() => navigate('/setlists')}>Voltar</Button>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={() => navigate(`/setlists/${setlistId}`)}>
            <ArrowLeft className="w-5 h-5" />
          </Button>
          <span className="text-muted-foreground text-sm">Voltar ao editor</span>
        </div>
      </div>

      <div className="text-center space-y-2">
        <h1 className="text-3xl font-heading font-bold">{setlist.name}</h1>
        {setlist.date && <p className="text-muted-foreground">{setlist.date}</p>}
        {setlist.notes && <p className="text-sm text-muted-foreground italic">{setlist.notes}</p>}
        <Badge variant="secondary">{setlistSongs.length} músicas</Badge>
      </div>

      <Separator />

      {setlistSongs.map((song, index) => {
        const structure = song.edited_structure?.length > 0 ? song.edited_structure : song.original_structure;
        return (
          <Card key={song.id} className="overflow-hidden">
            <CardHeader className="bg-muted/30 pb-3">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <span className="text-2xl font-heading font-bold text-primary">{index + 1}</span>
                  <div>
                    <CardTitle className="text-xl font-heading">{song.title}</CardTitle>
                    <p className="text-sm text-muted-foreground">{song.artist}</p>
                  </div>
                </div>
                {song.youtube_url && (
                  <a href={song.youtube_url} target="_blank" rel="noopener noreferrer">
                    <Button variant="outline" size="sm" className="gap-1">
                      <Youtube className="w-3 h-3" />
                    </Button>
                  </a>
                )}
              </div>
              <div className="flex flex-wrap gap-2 mt-2">
                {song.key && <Badge className="gap-1"><Key className="w-3 h-3" /> {song.key}</Badge>}
                {song.bpm > 0 && <Badge variant="outline" className="gap-1"><Gauge className="w-3 h-3" /> {song.bpm} BPM</Badge>}
                {song.duration && <Badge variant="outline" className="gap-1"><Clock className="w-3 h-3" /> {song.duration}</Badge>}
                {song.edited_structure?.length > 0 && <Badge className="bg-accent text-accent-foreground">Editada</Badge>}
              </div>
            </CardHeader>
            <CardContent className="p-4 space-y-4">
              <StructureTimeline structure={structure} />

              <Tabs defaultValue="structure" className="w-full">
                <TabsList className="w-full">
                  <TabsTrigger value="structure" className="flex-1">Estrutura</TabsTrigger>
                  <TabsTrigger value="chords" className="flex-1">Cifra</TabsTrigger>
                </TabsList>
                <TabsContent value="structure" className="mt-3 space-y-1">
                  {structure?.map((sec, i) => (
                    <div key={i} className="flex items-start gap-3 p-2 rounded-lg hover:bg-muted/30 transition-colors">
                      <Badge variant="outline" className="text-[10px] min-w-[75px] justify-center mt-0.5">
                        {sec.start_time} - {sec.end_time}
                      </Badge>
                      <div className="flex-1">
                        <p className="font-medium text-sm">{sec.section}</p>
                        {sec.lyrics && <p className="text-xs text-muted-foreground mt-0.5 whitespace-pre-line">{sec.lyrics}</p>}
                        {sec.notes && <p className="text-xs text-accent italic mt-0.5">{sec.notes}</p>}
                      </div>
                    </div>
                  ))}
                </TabsContent>
                <TabsContent value="chords" className="mt-3">
                  {song.chords ? (
                    <pre className="whitespace-pre-wrap font-mono text-sm leading-relaxed bg-muted/50 rounded-lg p-4 overflow-x-auto">
                      {song.chords}
                    </pre>
                  ) : (
                    <p className="text-sm text-muted-foreground text-center py-4">Cifra não disponível</p>
                  )}
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}