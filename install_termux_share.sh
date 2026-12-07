#!/data/user/0/ai.antigem/files/usr/bin/bash
# Installs Android "Share -> Termux" hooks into ~/bin/

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$HOME/bin"

cat > "$HOME/bin/termux-file-editor" <<EOF
#!/data/user/0/ai.antigem/files/usr/bin/bash
export PATH="\$PREFIX/bin:\$PATH"
python3 "$DIR/drop_cli.py" upload "\$1"
read -n 1 -s -r -p "Press any key to close..."
EOF

cat > "$HOME/bin/termux-url-opener" <<EOF
#!/data/user/0/ai.antigem/files/usr/bin/bash
export PATH="\$PREFIX/bin:\$PATH"
python3 "$DIR/drop_cli.py" note "\$1"
read -n 1 -s -r -p "Press any key to close..."
EOF

chmod +x "$HOME/bin/termux-file-editor" "$HOME/bin/termux-url-opener"
echo "✅ Installed Share hooks into ~/bin/!"
echo "Now configure your URL and PIN once:"
echo "  python3 $DIR/drop_cli.py config --url https://file-drop-xfqe.onrender.com --pin YOUR_PIN"
