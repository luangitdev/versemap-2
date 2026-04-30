import React, { useState, useMemo, useEffect } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import toast from 'react-hot-toast';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue
} from '@/components/ui/select';
import {
  ArrowLeft, Plus, Trash2, Eye, Loader2, Music, GripVertical,
  Search, Key, Gauge, Clock
} from 'lucide-react';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger
} from '@/components/ui/dialog';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { motion } from 'framer-motion';
import StructureTimeline from '@/components/songs/StructureTimeline';

export default function SetlistDetail() {
  const setlistId = window.location.pathname.split('/').pop();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [songSearch, setSongSearch] = useState('');
  const [notes, setNotes] = useState('');

  const { data: setlist, isLoading: loadingSetlist } = useQuery({
    queryKey: ['setlist', setlistId],
    queryFn: () => base44.entities.Setlist.list().then(s => s.find(sl => sl.id === setlistId)),
    enabled: !!setlistId,
  });

  const { data: allSongs = [] } = useQuery({
    queryKey: ['songs'],
    queryFn: () => base44.entities.Song.list('-created_date'),
  });

  const updateMutation = useMutation({
    mutationFn: (data) => base44.entities.Setlist.update(setlistId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['setlist', setlistId] });
      queryClient.invalidateQueries({ queryKey: ['setlists'] });
      toast.success('Setlist atualizado!');
    },
  });

  const setlistSongs = useMemo(() => {
    if (!setlist?.song_ids || !allSongs.length) return [];
    return setlist.song_ids.map(id => allSongs.find(s => s.id === id)).filter(Boolean);
  }, [setlist, allSongs]);

  useEffect(() => {
    setNotes(setlist?.notes || '');
  }, [setlist?.notes]);

  const availableSongs = allSongs.filter(s =>
    !setlist?.song_ids?.includes(s.id) &&
    (s.title?.toLowerCase().includes(songSearch.toLowerCase()) ||
     s.artist?.toLowerCase().includes(songSearch.toLowerCase()))
  );

  const addSong = (songId) => {
    const newIds = [...(setlist.song_ids || []), songId];
    updateMutation.mutate({ song_ids: newIds });
    setAddDialogOpen(false);
  };

  const removeSong = (songId) => {
    const newIds = (setlist.song_ids || []).filter(id => id !== songId);
    updateMutation.mutate({ song_ids: newIds });
  };

  const handleDragEnd = (result) => {
    if (!result.destination) return;
    const items = Array.from(setlist.song_ids || []);
    const [reordered] = items.splice(result.source.index, 1);
    items.splice(result.destination.index, 0, reordered);
    updateMutation.mutate({ song_ids: items });
  };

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
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={() => navigate('/setlists')}>
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <span className="text-muted-foreground text-sm">Voltar aos Setlists</span>
      </div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}>
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl md:text-3xl font-heading font-bold">{setlist.name}</h1>
            <div className="flex items-center gap-2 mt-2">
              {setlist.date && <Badge variant="outline">{setlist.date}</Badge>}
              <Badge variant="secondary" className="capitalize">{setlist.status || 'rascunho'}</Badge>
              <Badge variant="secondary">{setlistSongs.length} músicas</Badge>
            </div>
          </div>
          <div className="flex gap-2">
            <Select
              value={setlist.status || 'draft'}
              onValueChange={(v) => updateMutation.mutate({ status: v })}
            >
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="draft">Rascunho</SelectItem>
                <SelectItem value="confirmed">Confirmado</SelectItem>
                <SelectItem value="archived">Arquivado</SelectItem>
              </SelectContent>
            </Select>
            <Link to={`/setlists/${setlistId}/view`}>
              <Button variant="outline" className="gap-2">
                <Eye className="w-4 h-4" /> Visualizar
              </Button>
            </Link>
          </div>
        </div>
      </motion.div>

      {/* Notes */}
      <Card>
        <CardContent className="p-4">
          <Textarea
            placeholder="Observações gerais do setlist..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => updateMutation.mutate({ notes })}
            className="min-h-[60px]"
          />
        </CardContent>
      </Card>

      {/* Songs */}
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-heading font-semibold">Músicas</h2>
        <Dialog open={addDialogOpen} onOpenChange={setAddDialogOpen}>
          <DialogTrigger asChild>
            <Button size="sm" className="gap-2">
              <Plus className="w-4 h-4" /> Adicionar Música
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[80vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Adicionar Música ao Setlist</DialogTitle>
            </DialogHeader>
            <div className="relative mb-4">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <Input
                placeholder="Buscar música..."
                value={songSearch}
                onChange={(e) => setSongSearch(e.target.value)}
                className="pl-10"
              />
            </div>
            <div className="space-y-2">
              {availableSongs.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-4">
                  Nenhuma música disponível
                </p>
              ) : (
                availableSongs.map(song => (
                  <div
                    key={song.id}
                    onClick={() => addSong(song.id)}
                    className="flex items-center gap-3 p-3 rounded-lg border border-border/50 hover:border-primary/30 hover:bg-muted/50 cursor-pointer transition-all"
                  >
                    {song.thumbnail_url ? (
                      <img src={song.thumbnail_url} className="w-12 h-12 rounded object-cover" alt="" />
                    ) : (
                      <div className="w-12 h-12 rounded bg-muted flex items-center justify-center">
                        <Music className="w-5 h-5 text-muted-foreground" />
                      </div>
                    )}
                    <div>
                      <p className="font-medium text-sm">{song.title}</p>
                      <p className="text-xs text-muted-foreground">{song.artist}</p>
                    </div>
                    {song.key && <Badge variant="outline" className="text-xs ml-auto">{song.key}</Badge>}
                  </div>
                ))
              )}
            </div>
          </DialogContent>
        </Dialog>
      </div>

      {setlistSongs.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-8 text-center">
            <Music className="w-10 h-10 mx-auto text-muted-foreground mb-3" />
            <p className="text-muted-foreground">Nenhuma música adicionada ao setlist</p>
          </CardContent>
        </Card>
      ) : (
        <DragDropContext onDragEnd={handleDragEnd}>
          <Droppable droppableId="setlist-songs">
            {(provided) => (
              <div {...provided.droppableProps} ref={provided.innerRef} className="space-y-2">
                {setlistSongs.map((song, index) => (
                  <Draggable key={song.id} draggableId={song.id} index={index}>
                    {(provided, snapshot) => (
                      <div
                        ref={provided.innerRef}
                        {...provided.draggableProps}
                        className={`${snapshot.isDragging ? 'shadow-lg' : ''}`}
                      >
                        <Card className="border-border/50">
                          <CardContent className="p-4 flex items-center gap-3">
                            <div {...provided.dragHandleProps} className="cursor-grab">
                              <GripVertical className="w-4 h-4 text-muted-foreground" />
                            </div>
                            <span className="text-lg font-heading font-bold text-muted-foreground w-8">
                              {index + 1}
                            </span>
                            {song.thumbnail_url ? (
                              <img src={song.thumbnail_url} className="w-14 h-14 rounded-lg object-cover" alt="" />
                            ) : (
                              <div className="w-14 h-14 rounded-lg bg-muted flex items-center justify-center">
                                <Music className="w-6 h-6 text-muted-foreground" />
                              </div>
                            )}
                            <div className="flex-1 min-w-0">
                              <Link to={`/songs/${song.id}`}>
                                <h3 className="font-semibold text-sm hover:text-primary transition-colors truncate">{song.title}</h3>
                              </Link>
                              <p className="text-xs text-muted-foreground">{song.artist}</p>
                              <div className="flex flex-wrap gap-1 mt-1">
                                {song.key && <Badge variant="outline" className="text-[10px] h-5 gap-0.5"><Key className="w-2.5 h-2.5" />{song.key}</Badge>}
                                {song.bpm > 0 && <Badge variant="outline" className="text-[10px] h-5 gap-0.5"><Gauge className="w-2.5 h-2.5" />{song.bpm}</Badge>}
                                {song.duration && <Badge variant="outline" className="text-[10px] h-5 gap-0.5"><Clock className="w-2.5 h-2.5" />{song.duration}</Badge>}
                              </div>
                            </div>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground hover:text-destructive"
                              onClick={() => removeSong(song.id)}
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          </CardContent>
                        </Card>
                      </div>
                    )}
                  </Draggable>
                ))}
                {provided.placeholder}
              </div>
            )}
          </Droppable>
        </DragDropContext>
      )}
    </div>
  );
}