import os
import sys
from django.apps import AppConfig


class ApiConfig(AppConfig):
    name = 'api'
    
    def ready(self):
        from .demographics_analytics import register_demographics_cache_signals
        register_demographics_cache_signals()

        non_serving_cmds = {
            'migrate', 'makemigrations', 'collectstatic',
            'test', 'check', 'shell', 'dbshell', 'showmigrations',
        }
        if any(cmd in non_serving_cmds for cmd in sys.argv):
            return
        if 'runserver' in sys.argv and '--noreload' not in sys.argv and os.environ.get('RUN_MAIN') != 'true':
            return
        try:
            from . import scheduler
            scheduler.start()
        except ImportError:
            pass
