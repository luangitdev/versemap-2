import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Music, ListMusic, Plus, LayoutList, Home, X, Menu } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const navItems = [
{ label: 'Início', path: '/', icon: Home },
{ label: 'Adicionar Música', path: '/add-song', icon: Plus },
{ label: 'Biblioteca', path: '/songs', icon: Music },
{ label: 'Setlists', path: '/setlists', icon: ListMusic }];


export default function Sidebar({ isOpen, onClose }) {
  const location = useLocation();

  return (
    <>
      {isOpen &&
      <div className="fixed inset-0 bg-black/50 z-40 lg:hidden" onClick={onClose} />
      }
      <aside className={cn(
        "fixed top-0 left-0 h-full w-64 bg-card border-r border-border z-50 flex flex-col transition-transform duration-300",
        "lg:translate-x-0 lg:static lg:z-auto",
        isOpen ? "translate-x-0" : "-translate-x-full"
      )}>
        <div className="p-6 flex items-center justify-between">
          <Link to="/" className="flex items-center gap-3" onClick={onClose}>
            <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center">
              <Music className="w-5 h-5 text-primary-foreground" />
            </div>
            <div>
              <h1 className="font-heading font-bold text-lg leading-none">Verse Map</h1>
              <p className="text-xs text-muted-foreground mt-0.5">Flow</p>
            </div>
          </Link>
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={onClose}>
            <X className="w-5 h-5" />
          </Button>
        </div>

        <nav className="flex-1 px-3 space-y-1">
          {navItems.map((item) => {
            const isActive = location.pathname === item.path;
            return (
              <Link
                key={item.path}
                to={item.path}
                onClick={onClose}
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all",
                  isActive ?
                  "bg-primary text-primary-foreground" :
                  "text-muted-foreground hover:text-foreground hover:bg-muted"
                )}>
                
                <item.icon className="w-4 h-4" />
                {item.label}
              </Link>);

          })}
        </nav>

        <div className="p-4 mx-3 mb-4 rounded-lg bg-muted/50">
          <p className="text-xs text-muted-foreground text-center">
            Ministério de Louvor
          </p>
        </div>
      </aside>
    </>);

}