import React, { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Trash2, Plus, GripVertical, RotateCcw, Save, Copy } from 'lucide-react';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';

const sectionColors = {
  'Introdução': 'bg-chart-3/15 text-chart-3 border-chart-3/30',
  'Verso': 'bg-chart-1/15 text-chart-1 border-chart-1/30',
  'Pré-Refrão': 'bg-chart-4/15 text-chart-4 border-chart-4/30',
  'Refrão': 'bg-chart-2/15 text-chart-2 border-chart-2/30',
  'Ponte': 'bg-chart-5/15 text-chart-5 border-chart-5/30',
  'Interlúdio': 'bg-muted text-muted-foreground border-border',
  'Solo': 'bg-accent/15 text-accent border-accent/30',
  'Ministração': 'bg-primary/15 text-primary border-primary/30',
  'Encerramento': 'bg-destructive/15 text-destructive border-destructive/30',
};

function getSectionColor(section) {
  for (const [key, value] of Object.entries(sectionColors)) {
    if (section.toLowerCase().includes(key.toLowerCase())) return value;
  }
  return 'bg-muted text-muted-foreground border-border';
}

export default function StructureEditor({ structure, onSave, onReset, isEdited }) {
  const [sections, setSections] = useState(structure || []);
  const [hasChanges, setHasChanges] = useState(false);

  const handleDragEnd = (result) => {
    if (!result.destination) return;
    const items = Array.from(sections);
    const [reordered] = items.splice(result.source.index, 1);
    items.splice(result.destination.index, 0, reordered);
    setSections(items);
    setHasChanges(true);
  };

  const updateSection = (index, field, value) => {
    const updated = [...sections];
    updated[index] = { ...updated[index], [field]: value };
    setSections(updated);
    setHasChanges(true);
  };

  const removeSection = (index) => {
    setSections(sections.filter((_, i) => i !== index));
    setHasChanges(true);
  };

  const duplicateSection = (index) => {
    const newSections = [...sections];
    newSections.splice(index + 1, 0, { ...sections[index] });
    setSections(newSections);
    setHasChanges(true);
  };

  const addSection = () => {
    setSections([...sections, { section: 'Nova Seção', start_time: '', end_time: '', lyrics: '', notes: '' }]);
    setHasChanges(true);
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <CardTitle className="text-lg font-heading">
            {isEdited ? 'Estrutura Editada' : 'Estrutura Original'}
          </CardTitle>
          {isEdited && <Badge className="bg-accent text-accent-foreground">Customizada</Badge>}
        </div>
        <div className="flex gap-2">
          {onReset && (
            <Button variant="outline" size="sm" onClick={onReset}>
              <RotateCcw className="w-4 h-4 mr-1" /> Restaurar Original
            </Button>
          )}
          {hasChanges && (
            <Button size="sm" onClick={() => { onSave(sections); setHasChanges(false); }}>
              <Save className="w-4 h-4 mr-1" /> Salvar
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        <DragDropContext onDragEnd={handleDragEnd}>
          <Droppable droppableId="structure">
            {(provided) => (
              <div {...provided.droppableProps} ref={provided.innerRef} className="space-y-2">
                {sections.map((sec, index) => (
                  <Draggable key={index} draggableId={`section-${index}`} index={index}>
                    {(provided, snapshot) => (
                      <div
                        ref={provided.innerRef}
                        {...provided.draggableProps}
                        className={`rounded-lg border p-3 transition-shadow ${snapshot.isDragging ? 'shadow-lg bg-card' : 'bg-card/50'}`}
                      >
                        <div className="flex items-start gap-2">
                          <div {...provided.dragHandleProps} className="mt-2 cursor-grab">
                            <GripVertical className="w-4 h-4 text-muted-foreground" />
                          </div>
                          <div className="flex-1 space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Input
                                value={sec.section}
                                onChange={(e) => updateSection(index, 'section', e.target.value)}
                                className="w-48 font-medium text-sm h-8"
                              />
                              <Badge variant="outline" className={`text-xs ${getSectionColor(sec.section)}`}>
                                {sec.start_time || '00:00'} - {sec.end_time || '00:00'}
                              </Badge>
                              <Input
                                value={sec.start_time || ''}
                                onChange={(e) => updateSection(index, 'start_time', e.target.value)}
                                placeholder="Início"
                                className="w-20 text-xs h-8"
                              />
                              <Input
                                value={sec.end_time || ''}
                                onChange={(e) => updateSection(index, 'end_time', e.target.value)}
                                placeholder="Fim"
                                className="w-20 text-xs h-8"
                              />
                            </div>
                            {sec.lyrics && (
                              <Textarea
                                value={sec.lyrics}
                                onChange={(e) => updateSection(index, 'lyrics', e.target.value)}
                                className="text-sm min-h-[60px]"
                                placeholder="Letra desta seção..."
                              />
                            )}
                            <Input
                              value={sec.notes || ''}
                              onChange={(e) => updateSection(index, 'notes', e.target.value)}
                              placeholder="Observações..."
                              className="text-xs h-7"
                            />
                          </div>
                          <div className="flex flex-col gap-1">
                            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => duplicateSection(index)}>
                              <Copy className="w-3 h-3" />
                            </Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => removeSection(index)}>
                              <Trash2 className="w-3 h-3" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </Draggable>
                ))}
                {provided.placeholder}
              </div>
            )}
          </Droppable>
        </DragDropContext>
        <Button variant="outline" className="w-full mt-3" onClick={addSection}>
          <Plus className="w-4 h-4 mr-2" /> Adicionar Seção
        </Button>
      </CardContent>
    </Card>
  );
}
