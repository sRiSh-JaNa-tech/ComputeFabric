import os
import sys
import json
import time
import threading
import contextlib
import traceback
import io
import base64
import secrets
import string
import socket
import types
import websocket
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from flask import Flask, jsonify, render_template_string
from dotenv import load_dotenv
try:
    from .cust_func.get_specs import get_system_info
except ImportError:
    from cust_func.get_specs import get_system_info
from waitress import serve
