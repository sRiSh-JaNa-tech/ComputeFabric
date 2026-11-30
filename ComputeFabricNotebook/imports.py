from flask import Flask, request, render_template, jsonify
from flask_cors import CORS
import sys
import io
import base64
import traceback
import contextlib
import uuid
import platform
import requests
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from dotenv import load_dotenv
from waitress import serve
