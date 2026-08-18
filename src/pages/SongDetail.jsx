import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import toast from 'react-hot-toast';
import {
  ArrowLeft, Music, Gauge, Clock, Key,
  Loader2, Trash2, Youtube
} from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel,
  AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger
} from '@/components/ui/alert-dialog';
import { motion } from 'framer-motion';
import StructureEditor from '@/components/songs/StructureEditor';
import StructureTimeline from '@/components/songs/StructureTimeline';
import ChordSheet from '@/components/songs/ChordSheet';

export default function SongDetail() {
  const urlParams = new URLSearchParams(window.location.search);
  const songId = window.location.pathname.split('/').pop();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  console.log('[SongDetail] rendering songId=', songId);


  const { data: song, isLoading } = useQuery({
    queryKey: ['song', songId],
    queryFn: () => base44.entities.Song.list().then(songs => songs.find(s => s.id === songId)),
    enabled: !!songId,
  });

  const updateMutation = useMutation({
    mutationFn: (data) => base44.entities.Song.update(songId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['song', songId], refetchType: 'all' });
      queryClient.invalidateQueries({ queryKey: ['songs'], refetchType: 'all' });
    },
  });

  const [reanalyzing, setReanalyzing] = useState(false);
  const [inferring, setInferring] = useState(false);
  const [activeTab, setActiveTab] = useState('structure');
  const [jobStatus, setJobStatus] = useState(null);

  useEffect(() => {
    if (song?.chords) setActiveTab('chords');
  }, [song]);

  // Poll active enrichment job.
  useEffect(() => {
    if (!jobStatus || jobStatus.status === 'done' || jobStatus.status === 'failed') return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/jobs/${jobStatus.id}`);
        const data = await res.json();
        setJobStatus(data);
        if (data.status === 'done' || data.status === 'failed') {
          clearInterval(interval);
          queryClient.invalidateQueries({ queryKey: ['song', songId], refetchType: 'all' });
        }
      } catch (_) {}
    }, 3000);
    return () => clearInterval(interval);
  }, [jobStatus, songId, queryClient]);

  const getApiHeaders = () => {
    const token = window.VERSEMAP_API_TOKEN || '';
    return token ? { 'X-API-Token': token } : {};
  };

  const handleReanalyze = async () => {
    if (!song?.id) return toast.error('Música não disponível');
    setReanalyzing(true);
    toast.loading('Reanalisando...');
    try {
      const res = await fetch(`/api/jobs/enrich/${song.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getApiHeaders() },
        body: JSON.stringify({ force: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setJobStatus({ id: data.jobId, status: data.status, step: 'queued', progress: 0 });
      toast.dismiss();
      toast.success('Reanálise iniciada');
    } catch (e) {
      toast.dismiss();
      toast.error(String(e.message || e));
    } finally {
      setReanalyzing(false);
    }
  };

  const handleInfer = async () => {
    // Infer is now just a lightweight enrichment job.
    await handleReanalyze();
  };

  const deleteMutation = useMutation({
    mutationFn: () => base44.entities.Song.delete(songId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      navigate('/songs');
      toast.success('Música excluída');
    },
  });

  if (isLoading) {
    return (
      <div className="flex justify-center py-24">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!song) {
    return (
      <div className="text-center py-24">
        <Music className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
        <p className="text-muted-foreground">Música não encontrada</p>
        <Button variant="outline" className="mt-4" onClick={() => navigate('/songs')}>
          Voltar à Biblioteca
        </Button>
      </div>
    );
  }

  const activeStructure = song.edited_structure?.length > 0
    ? song.edited_structure
    : (song.inferred_structure?.length > 0 ? song.inferred_structure : song.original_structure);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={() => navigate('/songs')}>
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <span className="text-muted-foreground text-sm">Voltar à Biblioteca</span>
      </div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}>
        <Card className="overflow-hidden">
          <div className="flex flex-col md:flex-row">
            {song.thumbnail_url && (
              <div className="w-full md:w-72 h-48 md:h-auto flex-shrink-0">
                <img src={song.thumbnail_url} alt={song.title} className="w-full h-full object-cover" />
              </div>
            )}
            <CardContent className="p-6 flex-1">
              <div className="flex justify-between items-start">
                <div>
                  <h1 className="text-2xl font-heading font-bold">{song.title}</h1>
                    <p className="text-muted-foreground">{song.artist || 'Artista desconhecido'}</p>
                    <div className="text-sm text-muted-foreground mt-1">
                      <strong>Cifras:</strong>{' '}{song.chords ? `${song.chords.split('\n').filter(l => l.trim()).length} linhas` : 'nenhuma'}
                    </div>
                </div>
                <div className="flex gap-2">
                  {song.youtube_url && (
                    <a href={song.youtube_url} target="_blank" rel="noopener noreferrer">
                      <Button variant="outline" size="icon">
                        <Youtube className="w-4 h-4" />
                      </Button>
                    </a>
                  )}
                  <Button variant="outline" size="icon" onClick={handleInfer} disabled={inferring} title="Inferir Tom/BPM">
                    {inferring ? <Loader2 className="w-4 h-4 animate-spin" /> : <Gauge className="w-4 h-4" />}
                  </Button>
                  <Button variant="ghost" size="icon" onClick={handleReanalyze} disabled={reanalyzing} title="Reanalisar áudio">
                    {reanalyzing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Music className="w-4 h-4" />}
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="outline" size="icon" className="text-destructive">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Excluir música?</AlertDialogTitle>
                        <AlertDialogDescription>
                          Esta ação não pode ser desfeita. A música será removida permanentemente.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction onClick={() => deleteMutation.mutate()}>
                          Excluir
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 mt-4">
                {song.key && (
                  <Badge variant="outline" className="gap-1"><Key className="w-3 h-3" /> Tom: {song.key}</Badge>
                )}
                {song.bpm > 0 && (
                  <Badge variant="outline" className="gap-1"><Gauge className="w-3 h-3" /> {song.bpm} BPM</Badge>
                )}
                {song.duration && (
                  <Badge variant="outline" className="gap-1"><Clock className="w-3 h-3" /> {song.duration}</Badge>
                )}
                {song.edited_structure?.length > 0 && (
                  <Badge className="bg-accent text-accent-foreground">Estrutura Editada</Badge>
                )}
                {song.enrichment_status === 'pending' && (
                  <Badge variant="outline" className="gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Enriquecimento pendente</Badge>
                )}
                {song.enrichment_status === 'running' && (
                  <Badge variant="outline" className="gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Enriquecendo áudio...</Badge>
                )}
                {jobStatus && jobStatus.status !== 'done' && jobStatus.status !== 'failed' && (
                  <Badge variant="outline" className="gap-1"><Loader2 className="w-3 h-3 animate-spin" /> {jobStatus.step} ({jobStatus.progress}%)</Badge>
                )}
                {jobStatus?.status === 'failed' && (
                  <Badge variant="destructive" className="gap-1">Falha no enriquecimento</Badge>
                )}
              </div>
              <div className="mt-4">
                <StructureTimeline structure={activeStructure} />
              </div>
            </CardContent>
          </div>
        </Card>
      </motion.div>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v)}>
        <TabsList>
          <TabsTrigger value="structure">Estrutura</TabsTrigger>
          <TabsTrigger value="chords">Cifra</TabsTrigger>
          <TabsTrigger value="original">Original</TabsTrigger>
          {song.edited_structure?.length > 0 && (
            <TabsTrigger value="custom">Customizada</TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="structure" className="mt-4">
          <StructureEditor
            structure={activeStructure}
            isEdited={song.edited_structure?.length > 0}
            onSave={(newStructure) => updateMutation.mutate({ edited_structure: newStructure })}
            onReset={song.edited_structure?.length > 0
              ? () => updateMutation.mutate({ edited_structure: [] })
              : undefined
            }
          />
        </TabsContent>

        <TabsContent value="chords" className="mt-4">
          <ChordSheet chords={song.chords} songKey={song.key} />
          {!song.chords && (
            <Card className="border-dashed">
              <CardContent className="p-8 text-center">
                <p className="text-muted-foreground">Nenhuma cifra disponível para esta música</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="original" className="mt-4">
          {song.original_structure?.length > 0 ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg font-heading">Estrutura Original</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                {song.original_structure.map((sec, i) => (
                  <div key={i} className="flex items-start gap-3 p-3 rounded-lg bg-muted/30">
                    <Badge variant="outline" className="text-xs min-w-[80px] justify-center">
                      {sec.start_time} - {sec.end_time}
                    </Badge>
                    <div>
                      <p className="font-medium text-sm">{sec.section}</p>
                      {sec.lyrics && <p className="text-xs text-muted-foreground mt-1 whitespace-pre-line">{sec.lyrics}</p>}
                      {sec.notes && <p className="text-xs text-accent mt-1 italic">{sec.notes}</p>}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : (
            <Card className="border-dashed">
              <CardContent className="p-8 text-center">
                <p className="text-muted-foreground">Estrutura original não disponível</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {song.edited_structure?.length > 0 && (
          <TabsContent value="custom" className="mt-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-lg font-heading">Estrutura Customizada</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <StructureTimeline structure={song.edited_structure} />
                {song.edited_structure.map((sec, i) => (
                  <div key={i} className="flex items-start gap-3 p-3 rounded-lg bg-muted/30">
                    <Badge variant="outline" className="text-xs min-w-[80px] justify-center">
                      {sec.start_time} - {sec.end_time}
                    </Badge>
                    <div>
                      <p className="font-medium text-sm">{sec.section}</p>
                      {sec.lyrics && <p className="text-xs text-muted-foreground mt-1 whitespace-pre-line">{sec.lyrics}</p>}
                      {sec.notes && <p className="text-xs text-accent mt-1 italic">{sec.notes}</p>}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}