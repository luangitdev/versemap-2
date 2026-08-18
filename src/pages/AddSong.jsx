import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import toast from 'react-hot-toast';
import { Youtube, Loader2, Music, Sparkles } from 'lucide-react';
import { motion } from 'framer-motion';

function extractYoutubeId(url) {
  const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/))([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

function getApiHeaders() {
  const token = window.VERSEMAP_API_TOKEN || '';
  return token ? { 'X-API-Token': token } : {};
}

export default function AddSong() {
  const [url, setUrl] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [step, setStep] = useState('idle');
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const videoId = extractYoutubeId(url);
  const thumbnailUrl = videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : null;

  const handleProcess = async () => {
    if (!url.trim()) return;
    setIsProcessing(true);
    setStep('analyzing');

    try {
      const res = await fetch('/api/songs/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getApiHeaders() },
        body: JSON.stringify({ youtube_url: url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);

      setStep('saving');
      const song = data.song;
      if (!song?.id) throw new Error('Resposta do servidor não contém música');

      queryClient.invalidateQueries({ queryKey: ['songs'] });
      toast.success(data.created
        ? `"${song.title}" adicionada com sucesso!`
        : `"${song.title}" atualizada com sucesso!`
      );
      navigate(`/songs/${song.id}`);
    } catch (err) {
      toast.error(`Falha ao processar música: ${err.message}`);
    } finally {
      setIsProcessing(false);
      setStep('idle');
    }
  };

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}>
        <h1 className="text-2xl md:text-3xl font-heading font-bold">Adicionar Música</h1>
        <p className="text-muted-foreground mt-1">Cole o link do YouTube para analisar automaticamente a estrutura</p>
      </motion.div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <Youtube className="w-5 h-5 text-destructive" /> Link do YouTube
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label>URL do Vídeo</Label>
              <Input
                placeholder="https://www.youtube.com/watch?v=..."
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={isProcessing}
              />
            </div>

            {thumbnailUrl && (
              <div className="rounded-lg overflow-hidden border border-border">
                <img src={thumbnailUrl} alt="Thumbnail" className="w-full aspect-video object-cover" />
              </div>
            )}

            <Button
              onClick={handleProcess}
              disabled={!url.trim() || isProcessing}
              className="w-full gap-2"
              size="lg"
            >
              {isProcessing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {step === 'analyzing' && 'Analisando vídeo...'}
                  {step === 'saving' && 'Salvando música...'}
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" /> Processar Música
                </>
              )}
            </Button>
          </CardContent>
        </Card>
      </motion.div>

      {isProcessing && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
          <Card className="border-primary/20 bg-primary/5">
            <CardContent className="p-6 text-center space-y-3">
              <div className="flex justify-center">
                <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center">
                  <Music className="w-8 h-8 text-primary animate-pulse" />
                </div>
              </div>
              <h3 className="font-heading font-semibold">Processando sua música</h3>
              <p className="text-sm text-muted-foreground">
                Estamos buscando letra, cifra e estrutura. O enriquecimento por áudio (timestamps reais, BPM) acontece em segundo plano.
              </p>
              <div className="flex justify-center gap-1">
                {[0, 1, 2].map(i => (
                  <motion.div
                    key={i}
                    className="w-2 h-2 rounded-full bg-primary"
                    animate={{ scale: [1, 1.5, 1] }}
                    transition={{ repeat: Infinity, delay: i * 0.2, duration: 0.8 }}
                  />
                ))}
              </div>
            </CardContent>
          </Card>
        </motion.div>
      )}
    </div>
  );
}
